# Architecture

> **Encryption at rest is built** (WP5), and **statements are uploaded through a format
> registry** (WP6: Trading 212 exports, Interactive Brokers activity statements, a generic
> CSV). Statement and activity upload is the only data source, and nothing runs in the
> background except a market-data cron. Every table holding a
> user's rows (accounts, raw payloads, import batches and rows, transactions, broker evidence,
> reconciliation runs, classification overrides, and the valuation snapshot) is sealed behind
> a vault repository (see "Vault"); only metadata and blind indexes stay plaintext. The
> **Vercel and Neon configuration is ready** (WP7a; see "Deployment" and `docs/DEPLOYMENT.md`);
> nothing is deployed yet.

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

A position that goes below zero (an option sold to open) carries no cost. An acquisition while
short first closes the short: only the part that opens a long holding becomes book cost, in
proportion to the quantity (`LedgerEffect.covered` names the part that covered), and the
valuation counts the covering part as a realised result rather than adding it to the cost pool.
A position that is closed or short has a book cost of zero, so no cost carries into a later
holding, and a sale that adds to a short removes nothing from a holding.

`src/lib/import/snowball.ts` is the importer for such sources (Snowball Analytics exports
of accounts without a cash position). It is script-only (`scripts/import-snowball.ts`, unlocked
through the vault), beside the upload registry rather than in it, as are correction batches
(`scripts/import-corrections.ts`); both stage and commit through the same engine. It emits a `DEPOSIT` before each `BUY`, a `WITHDRAWAL`
after each `SELL` and each `DIVIDEND`, and nothing for Snowball's own cash rows, so the
account's cash is always zero and every purchase is an external contribution on its date.
Rows the file cannot support are returned as held out with a reason (a dividend on an
instrument the file never recorded buying, a split while nothing is held, custom price
points) and recorded in the raw payload's metadata. Row ids are derived from the row's own
facts, so importing a newer export of the same account adds only its new rows.

Aviva workplace pension yearly statements (PDF) are read by `src/lib/import/aviva-statement.ts`
from the text `pdftotext -layout` makes of them (`src/lib/import/pdf-text.ts`, on the host
only). A statement is the plan's complete record with a real cash account, so contributions are
`DEPOSIT`s and trades are paid from the plan's cash; the deposit-plus-purchase rule does not
apply. It is script-only (`scripts/import-aviva-statements.ts`; the work after parsing is
`src/lib/import/aviva-statement-load.ts`): each statement must add up to its own summary and the
statements must chain from the plan's opening before anything is written, each statement's text
is the raw payload of its own batch, and the ledger's units and cash are then compared with the
last statement. See `docs/importers/aviva-pension.md`.

Broker evidence follows the same provenance rule as transaction imports. A validated manual
snapshot write consumes one raw occurrence and stores a normalized complete-set record plus
all positions and cash balances in a single transaction; an uploaded statement's evidence is
the one deliberate exception, stored from the statement's own raw payload in its batch's commit
(see "Evidence From A Statement"). Completeness is recorded
independently for position and cash domains, so an explicit empty report remains distinct
from missing evidence. The writer checks user, account, provider, and payload kind; database
foreign keys preserve referential integrity. Deleting raw
content leaves the set and normalized snapshots intact but clears its optional payload
reference.

Authenticated manual ingestion follows the same path: the route authenticates before
reading, retains the exact bounded JSON body as `MANUAL_JSON`, then validates and calls
`storeBrokerSnapshots()`. A currency is taken as written and must be an upper-case ISO code
(`GBp` is refused rather than read as pounds); a position named by ISIN, FIGI, or symbol is
found as the importers' identity lookup finds it (the instrument's field or a canonical alias),
among the instruments the user has traded or evidenced. A broker snapshot file
(`src/lib/ledger/broker-snapshot-file.ts`, `scripts/record-broker-snapshot.ts`) is checked
offline against the same size limit and schema, and compared with the account's holdings and
cash from its rows traded up to the end of the `asOf` day (UTC). Reconciliation compares each
set the same way (below). Parse and validation failures remain auditable `FAILED` raw
occurrences; normalized sets are written only after validation. The reconciliation form
exposes independent completeness controls, including explicit empty domains.

Reconciliation chooses the newest complete position set and newest complete cash set
independently for each account. Each set is compared with the ledger as the broker saw it: the
account replayed through its rows dated up to the end of the set's `asOf` day (UTC), per domain,
since positions and cash can come from sets of different dates. The day, not the instant: a row
from a source that gives only a date carries a nominal time of day, and the broker's report
already shows it. So a row dated after the evidence is not a difference, and a later row cannot
hide a difference on the evidence's day. Evidence without a usable date (not a real instant, or
a day after today's in UTC) is compared with the present ledger. Each evidence item records
which ledger it was compared with (`ledgerThrough`: the UTC day, or null for the present
ledger), and the page shows it. Keys omitted from a selected complete set compare against
broker zero; a ledger domain with no complete broker set is `STALE` (against the present
ledger), not implicitly empty or matched. Each reconciliation item stores the exact set that
supplied its evidence. The ledger and both evidence domains are read from one state of the
database (a read-only `REPEATABLE READ` transaction, `readLedgerSnapshot`), and the comparison is
made outside it: a statement that commits its rows and its evidence together is either wholly in
a run or wholly out of it, so its evidence is never compared with a ledger that lacks its rows.

## Ingestion Flow

Imports are keyed by `TransactionSource` (today `CSV` and `MANUAL`) and each source names the
`RawPayloadKind` that must back it (`SOURCE_PAYLOAD_KIND` in `src/lib/ledger/ingestion.ts`).
`API_JSON` stays in the enum so a future connection can add its own source without touching
the engine; nothing in the commit path assumes a file upload.

1. Store a create-only raw occurrence, sealed, with provider metadata and SHA-256 hash (kept
   as a content-identity blind index). Identical bytes remain distinct occurrences; each
   import batch owns exactly one.
2. Parse into canonical account/transaction/instrument DTOs (for uploads, through a statement
   format: see "Statement Formats").
3. Run the dedupe/conflict engine in dry-run mode for preview. A row whose identity repeats an
   earlier NEW row of the same batch is classified against that row, as the commit will once it
   is inserted (DUPLICATE, or CONFLICT with the differing fields, naming no ledger row), so a
   preview never promises a row the commit refuses.
4. Reclassify every non-invalid row against current ledger state during a serializable
   commit. Insert only rows that are still `NEW`; skip exact duplicates and preserve
   economic or instrument differences as reviewable conflicts. A row's identity is its dedupe
   key (`src/lib/ledger/dedup.ts`), stored only as the import-identity blind index; the
   unique index on (user, account, import identity) with `ON CONFLICT DO NOTHING` makes a
   repeated import add nothing, and a row that lost a race is re-read by that index and
   compared.
5. Manual corrections are represented as import/repair batches, not hidden transaction edits.

**Strict commits.** A caller that decided from its own reading of the ledger states what every
row must be at commit (`expect` in `CommitOptions`): `ALL_NEW`, or `NEW_OR_DUPLICATE` (inserted,
or an exact duplicate of a stored row, so the committed ledger holds every row as staged). A row
that classifies otherwise inside the serializable transaction (a conflict, an invalid row, or a
duplicate under `ALL_NEW`) throws `CommitRefused` and the transaction rolls back: nothing is
written and the batch stays staged. Its problems name rows by number, disposition, and the
fields that differ, never their values. `commitImportBatches` commits several staged batches in
one transaction under one expectation, with checks the caller runs inside it before any row is
written (`before`) and after every batch's rows are (`after`); either every batch commits or
none does. The Imports page's commit states no expectation and commits each row as it
classifies.

**The command-line loaders' commit** (`stageAndCommit`, `src/lib/import/loader-commit.ts`).
The Schwab, Hargreaves Lansdown, Aviva statement, Aviva trade-confirmation, and Snowball loaders
and `scripts/import-corrections.ts` check against the ledger, then split their batches
(`planLoaderBatches`): a batch is "nothing new", and stores nothing, only when every row is an
exact duplicate of a stored row (or of an earlier batch's row); a conflicting or invalid row
refuses the import before anything is stored. Each remaining batch's exact input is stored and
staged, and all of them commit in one transaction: the loader's ledger check runs again inside
it (`before`; the trade-confirmation loader also requires the same trades to load), every row
must be new or an exact duplicate (`ALL_NEW` for corrections and trade confirmations), and every
row of a "nothing new" batch must still be stored once the rest are written (`after`). On any
refusal nothing is written, the staged batches and their stored inputs are discarded, and
`LoaderCommitRefused` says so; a refusal at the third file leaves the ledger as it was, not with
the first two committed. All of a loader's files share the commit's 30-second transaction, which
these files (hundreds to a few thousand rows) stay well inside.

The loaders' scripts print a failure through `operatorErrorText` (`src/lib/script-errors.ts`): a
usage mistake (`UsageError`, including a profile that fails its schema, each field named by
`readProfile`), a check of the script's own that stopped it (`ScriptRefusal`), a failed unlock,
and a loader's refusal (`LoaderCommitRefused` and each loader's `...Refused`, status 409) print
their messages; anything else prints only its class and location. What a pure reader of the
operator's own input throws is turned into a refusal (`readInput`) before any database is
opened. Inside `stageAndCommit` an unexpected failure contributes only its class to the
refusal's message.

Each batch's stored input names its run (`LOADER_GROUP_KEY`), and only `commitImportBatches`
given that run commits it. The single-batch commit (the Imports page's) also refuses a batch
whose stored input has a command-line loader's provider (`LOADER_PROVIDERS` in `ingestion.ts`)
but names no run: one staged before runs were recorded. Its message says to discard it and run
the loader again. Uploads' providers are not in that list, so an upload commits as before.

`scripts/import-statement.ts` (`importStatementFiles`, `src/lib/import/statement-cli.ts`)
commits registry-format files one at a time with `NEW_OR_DUPLICATE`, because each file can be
up to the 20,000-row cap and a new account's later files go into the account the first file's
commit made (found from that batch's own rows). A refused file is discarded and stops the run;
the files before it stay committed, the output names their batches, and the valuation is
rebuilt for them however the run ends. A check-only run exits non-zero when a file could not be
read or could not be committed as it is. Without `--show-figures` a warning prints as its kind,
a conflicting row by the fields that differ, and a self-check problem with its figures masked.

**Cost of a commit.** Within one preview or commit the engine remembers what every row would
otherwise look up again: the ledger account by key, the account's transactions with the
batch's import identities (one query per account, kept current as rows are inserted), and
account and instrument resolutions. NEW rows are inserted 1,000 per statement, flushed early
when a row repeats an identity still pending so that row is classified against the one just
inserted; import rows are updated 500 per statement. The decisions are the same as row by row.
On the development host a 20,000-row file (the upload cap) previews in about 7 s and commits in
about 15 s, inside the commit's 30-second serializable transaction; the commit route then counts
the user's instruments still without a market listing (no provider request) and rebuilds the
valuation. Since WP32 phase 1 the commit makes no market-data request: the import form's prepare
loop matches new instruments while the user stays; if not, a later visit to an analytics page or
to the Instrument prices page carries on, a few steps a visit.

## Statement Formats

`src/lib/import/formats/` is the registry: `detectFormats(content, fileName)` lists every format
that recognises a file (a broker's own signature, `certain`, before the generic CSV,
`possible`), and `getFormat(id)` returns one. A format is pure (no database, network, or
logger) and implements `detect(content, fileName)` and `parse(content, options)`, returning
canonical accounts and transactions, held-out rows with reasons, notes (rows deliberately not
separate ledger rows, columns not read), the period, period totals, the opening position, the
ending positions and cash it states as evidence, and `check(rows)`: its self-check over any
subset of its rows, or null when the file states no totals.

| Format | Detection | Account | Mapping | Held out | Self-check and evidence |
|---|---|---|---|---|---|
| `ibkr-activity-statement` (`ibkr-activity.ts` over `src/lib/import/ibkr-statement.ts`) | first record `Statement,Header,Field Name,Field Value` and `Title` = `Activity Statement` | named by the file: `ibkr:num:<account>`, base currency | trades in stocks and ETFs (commission inside the amount, trade currency), currency conversions as both legs plus a commission fee, deposits and withdrawals, dividends gross with withholding tax as `TAX` rows, interest, fees, and Cash Report `Sales Tax` as a period total | unknown sections (each row), corporate actions other than verified splits and identifier changes, option expiry, exercise, and assignment, other asset categories, unknown trade row kinds, a trade with a missing figure, proceeds of the wrong sign or not quantity times price, or a commission that pays the account, every row of an instrument whose contract id, exchange, symbol, ISIN, or name is not of its shape (an option also without a contract id or readable underlying, expiry, strike, and right), a row whose cell count differs from its section's header, unreadable cells, misplaced thousands separators, impossible dates and times, or more than twelve decimal places; a statement with an `Account` column (several accounts) is refused | opening cash plus the staged rows against ending cash per currency, opening quantities plus staged trades against Open Positions; a currency without stated starting or ending cash, or an unreadable row of the sections the check reads, fails it; evidence: Open Positions (complete only when the section is there, every row of it was read, and every lot's instrument has a summary that was read) and Cash Report ending cash (only when every currency's was read), as of 23:59:59 on the last day in the statement's zone |
| `trading212-csv` (`trading212.ts`) | header has `Action`, `Time` or `Time (UTC)`, `No. of shares`, `Price / share` | chosen by the user; Trading 212 accounts only | `Total` in `Currency (Total)` is the net amount: deposits, sales, and purchases written positive (a purchase's is the amount paid, recorded as cash out), withdrawals negative (positive only in an export that writes none negative), interest and dividends with their own sign; fee and tax columns are the breakdown when in the same currency; `Price / share` is the price in that currency (pence of a pounds total divided by 100); a price quoted in another currency is kept with it (`priceCurrency`, below); `Exchange rate` stays in metadata | stock splits, currency conversions, card spending, tax or return-of-capital or negative dividends, a Total whose sign contradicts its action, other actions, a symbol, ISIN, or name not of its shape, a row with the wrong number of cells, unreadable cells or more than twelve decimal places | none (the export states no balances) |
| `generic-csv` (`generic-csv.ts`) | header has a date, an action, and an amount column (names in `fieldAliases`) | chosen by the user; any institution | action words decide the type; an amount keeps its sign when it agrees with the action, interest keeps its own, and outflows written positive are cash out only when the file writes every outflow that way (noted); currency from the amount-currency column, else the account's (never the price's); `GBp` is pence; dates `YYYY-MM-DD` (optional UTC time) or `DD/MM/YYYY` | transfers, vests, splits, refunds and reversals, unknown actions, a sign that contradicts the action, a price in another currency with no amount currency, trades without a positive quantity or instrument, a symbol, ISIN, or name not of its shape, a row with the wrong number of cells, unreadable cells or more than twelve decimal places; a file with a month-first slash date or two columns for one field is refused | none |

- **Identity.** A row with the file's own id is keyed by it (numbered `#2`, `#3` when it repeats
  in one file); a row without one by its facts and its occurrence among the file's rows whose
  import identity hashes exactly the same facts (`identityFacts` in `src/lib/ledger/dedup.ts`:
  the trade day, not the instant), never its position, so two equal movements on one day are
  occurrences 1 and 2 and an overlapping later file adds only new rows (`numberOccurrences`).
  Interactive Brokers ids are built from the row's facts (`ibkr:<account>:<kind>:...`); a trade's
  from the contract id it was in at the time, its wall-clock time, quantity, and price, with
  executions alike in those numbered by proceeds and commission (`docs/importers/interactive-brokers.md`).
- **Instrument text.** A symbol must have a ticker's shape, an ISIN a check digit that agrees, and
  a name at most 120 printable characters (`src/lib/ledger/identifiers.ts`); a row that fails is
  held out, and no format reads a description column as a name. These strings reach the shared
  catalogue and provider requests.
- **Interactive Brokers time zone.** Trade times are wall-clock times in a zone the statement does
  not name: US Eastern unless the user chooses another on the form (`FormatOptions.timeZone`,
  `StatementFormat.defaultTimeZone`). The preview states the zone, the summary records it (so a
  replay uses it), and the preview warns when the account's earlier statements were read in
  another. A trade's id is built from the statement's text, so a different zone changes its
  instant (a conflict on re-import), never its identity.
- **Quoted prices in another currency (Trading 212).** A share priced in another currency than its
  cash keeps the quoted price with that currency (`priceCurrency`, on the canonical row and in the
  sealed transaction payload, present only then). The ledger loader gives every reader no price for
  such a row (`price` is null, as before WP10), so cash, cost, holdings, and ledger-price estimates
  are unchanged; only the price anchors and the cross-check read it (`priceQuote`).
- **Cash semantics are unchanged.** Amounts are net; Trading 212 rows are already in the account
  currency, so no conversion is involved; Interactive Brokers cash stays in the currency moved.
  No broker was added to the settles-in-account-currency list.
- **Nothing is skipped silently, and nothing is repaired.** Every data row is a ledger row, a
  held-out row with its reason, or a counted note (execution detail of an order); unknown columns
  are listed. A row is never changed to make it importable: a sign, a currency, a date order, or a
  time zone is never guessed.
- `scripts/check-ibkr-statement.ts` runs the same format offline and exits non-zero when a
  figure disagrees or a row is held out.

## Statement Upload

`POST /api/imports/preview` → `previewStatementUpload` (`src/lib/import/statements.ts`), then
`POST /api/imports/[id]/commit`, `POST /api/imports/[id]/rollback`, and
`POST /api/imports/[id]/discard` (`src/lib/ledger/ingestion.ts`). The Imports page explains, per
broker, which export to download and what happens to it, and lists recent imports with rollback
for a committed one and discard for a staged one. Discarding a staged import
(`discardStagedImportBatch`, after a confirmation) deletes its rows, the batch with its
statement summary and staged evidence, and its raw payload when nothing else references it; the
ledger is unchanged, so nothing is rebuilt. A committed or rolled-back batch is refused with 409
(rollback is the operation for those). Nothing expires on its own. The commit and rollback
routes answer the batch's bounded outcome (`importBatchOutcome`, `src/lib/import/batch-outcome.ts`:
id, status, counts, times, and the statement's evidence outcomes), never its rows or statement
summary, so a commit at the row cap cannot exceed the platform's 4.5 MB response limit.

- **Sizes** (`src/lib/import/limits.ts`, enforced in `upload.ts`). The browser gzips the file
  with `CompressionStream` (the platform refuses bodies above 4.5 MB) and refuses a file above
  16 MiB or a compressed file above 4 MiB before sending. The server reads the body with a
  running count and stops at 4 MiB plus 64 KiB of form overhead (a larger declared length is
  refused unread), requires gzip, inflates with zlib's `maxOutputLength` at 16 MiB (a
  decompression bomb stops at the limit; a 512 MiB bomb is refused without allocating its size),
  and requires strict UTF-8 (a byte-order mark is kept). A file may have at most 200,000 lines
  (counted before it is stored or parsed; both CSV parsers also stop one record past it) and
  stage at most 20,000 rows (the format runs in memory before the file is stored, so this is
  refused before storing too). Refusals are 413 or 415 with a message about sizes, never content.
- **Storage caps** (`limits.ts`). An upload is refused before it is stored when the user already
  has 25 previews staged (409) or their stored upload text would pass 512 MB (413); each refusal
  says what to delete. The Imports page (`loadImportsPageData`, `src/lib/import/imports-page.ts`)
  lists every staged preview whatever its age (discard) and every upload nothing uses: a file that
  failed to parse, or one whose staging never finished after 15 minutes (delete, `POST
  /api/uploads/[id]/delete`, `deleteUnimportedUpload`).
- **Format.** The user's choice (which must still detect) or the most certain detection.
- **Accounts.** A file that names its account (Interactive Brokers) is matched to an existing
  ledger account through the account-identity index of `ibkr:num:<account>`, or creates one; it
  is never merged into another account, and the preview says when the user has other accounts
  at that broker. A file that does not name one goes to the account the user chose: an existing
  one by id (a Trading 212 file only into a Trading 212 account), or a new one keyed
  `num:<account number>` when the user gives a number (so the same number finds it again
  through the index) and `upload:<random id>` otherwise. An existing account keeps its name and
  wrapper label.
- **Raw first.** Format, account, and the storage caps are settled and the file is parsed in
  memory (refusals write nothing), then the file is sealed as a raw payload before anything is
  staged. A file that fails to parse is still stored, `FAILED` with the reason, and listed for
  deletion. A Trading 212 or generic file is refused (409) for an account holding a committed
  import staged under summary version 1 (before WP10's identity rules), and an Interactive
  Brokers statement for an account holding one staged under version 1 or 2 (before trades were
  identified by contract id), until that import is rolled back (`ROW_IDENTITY_SINCE`). A file
  that names its own account is checked once read, still before anything is stored.
- **Period totals.** A statement total for its whole period (Interactive Brokers `Sales Tax`)
  is held out when another committed statement of the same format and account covers an
  overlapping but different period: a total cannot be split by date, and importing both would
  count the overlap twice. The self-check then shows the difference.
- **Self-check on the staged rows.** The check runs on exactly the rows staged (after any hold
  out), so it never claims a pass the ledger rows would not give. Commit refuses a failed check
  (409, `code: "SELF_CHECK_FAILED"`) unless the request says `acceptSelfCheckFailure: true`,
  which the form sends only after the user ticks that they have read the disagreeing figures.
  Nothing is adjusted to make a check pass.
- **Preview** (`StatementPreview`): format and why it was chosen, period, accounts (existing or
  new), counts by disposition plus held-out, up to 500 rows (conflicts and invalid first; a
  conflict lists each field with the ledger's and the file's value), up to 500 held-out rows,
  the self-check's figures (opening, rows give, statement says, difference), the evidence and
  what committing it would do, notes, and warnings: the same file uploaded before, rows of the
  file already in another of the user's accounts (through the import-identity index), and a new
  account whose statement opens with balances. Every amount and quantity is an exact decimal
  string; the form shows them as given.
- **Statement summary.** The batch's sealed payload keeps the format, the exact parse options
  (so `replayStoredUpload` re-runs the format on the raw payload and checks it gives the staged
  rows), the accounts, every held-out row, notes, warnings, the self-check, and the staged
  evidence with its preview and commit outcomes. `heldOutCount` is a plaintext count.
- **Idempotent and reversible.** The same file again adds no row and no evidence; an
  overlapping later statement adds only its new rows; an economic difference is a conflict.
  Rollback removes exactly a committed batch's rows and evidence (below); a staged batch is
  discarded, never rolled back (409). A rollback is refused (409) while another committed batch
  confirms one of its rows as a duplicate, or while another committed batch's match record
  (`MATCH_RECORD_KEY`, the Aviva trade-confirmation loader's record of which row answers for which
  order) names one of its rows of another source; the refusal names those batches. The check
  opens the sealed metadata of every other committed batch's stored input, never its content.
- **Failures leave a trace.** The import routes log one redacted line (`safeError`, the user id)
  for a 5xx outcome and nothing for a 4xx (`src/lib/import/route-errors.ts`).

## Evidence From A Statement

The rule (`storeStatementEvidence` in `src/lib/ledger/snapshots.ts`): **one uploaded statement
is one raw payload, which backs exactly one import batch and may also back the snapshot sets
parsed from that same file, written in the same commit.** Each batch still owns exactly one raw
payload, and a manual-evidence payload still backs only evidence.

- Commit (`commitStagedEvidence`, `src/lib/ledger/statement-evidence.ts`) runs after the batch's
  rows in the same serializable transaction. Each staged set (one per account and as-of time)
  creates its account if needed, resolves its instruments, and is compared with the account's
  stored sets at that as-of time: none stores it (`STORED`, pointing at the batch's raw payload);
  an identical one (as stored) adds nothing (`DUPLICATE`, naming the set); a different one is a
  `CONFLICT` and is not stored. Stored evidence is never replaced.
- `storeStatementEvidence` refuses unless the payload is the user's, of the source's kind, and
  the one this batch owns, the batch is still `STAGED` (so a committed statement can never gain
  evidence), and the account and instruments exist; the unique (raw payload, account, source,
  as-of) index refuses a second set for one account and time from one file.
- `storeBrokerSnapshots` (manual evidence) still refuses any payload that backs an import batch
  and any payload already processed; a manual payload, once processed, cannot back a batch.
- Rollback (`rollbackStatementEvidence`) deletes the sets from the batch's payload and every
  stored reconciliation run that used one of them (runs are derived), in the rollback's
  transaction; it is refused (409) while another committed upload's evidence matched one of
  them as a duplicate, as a ledger rollback is refused while another batch confirms its rows.
- Reconciliation therefore works from statements alone: the newest complete set per account
  and domain, by as-of time, is the latest statement's.

## Identity

Accounts use durable broker metadata such as the broker account number when available. The
ledger account key is `<institution slug>:<durable key>`, unique per user through its
account-identity blind index; a later import of the same account updates its descriptive
fields and never re-keys it (and never resets a wrapper label with an import that carries
none). The key itself, like every descriptive field, is sealed in the account's payload; an
institution's display name comes from the shared catalogue by slug, and for a broker outside the
catalogue it is the slug made readable. The catalogue (`INSTITUTION_CATALOGUE` in
`src/lib/ledger/institutions.ts`) is seeded by a migration; an import never adds to it, so a
broker the user names exists only in the sealed account payload. Settlement rules read the
account's sealed slug.

Instruments use aliases from day one so symbols, ISINs, CUSIPs, FIGIs, broker-specific
symbols, and exchange variants can converge onto one canonical instrument, through the same
serializable instrument resolution as commits. A broker-scoped alias is kept only for a
catalogue broker (aliases are shared rows), and a generic CSV claims none. A strong identifier
the catalogue does not know creates a new instrument even when its bare symbol belongs to
another (two instruments may share a ticker, and one user's file must not decide what another
can import); the new instrument takes only aliases no other instrument holds, so each alias stays
on one row (a symbol-only file is then refused as ambiguous, below). A catalogue broker's own ticker (Trading 212's) that belongs to
another instrument is left off when that instrument is another security by an identifier (it
holds a different ISIN, CUSIP, or FIGI, or a different contract id of the same broker): the ISIN or
contract id decides the instrument, the import goes ahead, and the ticker is reported as an
`UnattachedTicker` (`HELD_BY_ANOTHER_INSTRUMENT`) on the lookup and from
`resolveInstrumentWithNotes`, for a caller that has somewhere to show it (`resolveInstrument`
drops it). An identity that made a new instrument this way finds it again on a replay, by the
identifier it now holds. When the ticker's holder has no identifier to tell the two apart, it may
be the same security known so far by its ticker alone, and the row stays a conflict to review (a
commit of a new row with it is refused): an identifier reaches an instrument only through a
strong anchor. A bare (canonical) ticker another instrument holds is never a conflict; it is only
left unattached. Whenever resolution leaves a ticker (canonical or a broker's) off an instrument
because another holds it, it records that the ticker names more than one instrument: an alias of
type `symbol-shared` (`SHARED_TICKER_ALIAS_TYPE`) under the ticker's source, on the instrument it
was left off. Its value is the ticker, `|`, and that instrument's id, so every instrument a
ticker was left off carries its own marker (aliases are unique by source, type, and value; a
marker written by an earlier build carries the ticker alone and is read the same). An identity
with no ISIN, CUSIP, FIGI, or contract id that names an instrument by such a ticker can no longer
be answered by the catalogue alone. The importing user's own ledger answers it (WP26): the
ticker's claimants are its holder and every instrument marked for it, and when the user's ledger
already holds exactly one of them, the row resolves to that one. So a user whose ticker-only rows
went to an instrument keeps them there whatever another user imports later, and the user who
imported the other security keeps theirs. An identity that gives several tickers (a bare one and
a broker's) resolves this way only to an instrument every one of them names. A user whose ledger
holds none of the claimants, or more than one, gets `AMBIGUOUS` (with `sharedTicker`, and
`compatibleIds`: the instruments all of the identity's tickers name): the commit is refused with
a message naming the ticker and asking for the row's ISIN. A row that carries the
ISIN or contract id resolves as before. A ticker left off before this marker existed carries none
until an identity that names it with its identifier is resolved again.

The ledger's answer is `ownInstruments` (`src/lib/ledger/own-instruments.ts`): which of the
candidate instruments one of the user's transactions names, through the instrument blind index.
A commit leaves out the rows of every batch it is committing, so a row it has just written never
settles the question for a later row of the same commit, in the same file or another. What one
user's ledger decided is never written to the shared catalogue: a lookup settled this way is
`tentative` (`"own"`), and attaches no alias and writes no marker. A user who rolls back every row they had
in the instrument and imports the ticker-only file again is asked for the ISIN, because nothing
of theirs says which was meant.

A commit ends by looking up every identity it resolved once more, against the catalogue as the
commit leaves it and after the statement's evidence is stored (`recheckResolutions`,
`assertIdentityStillResolves`). It refuses, writing nothing:

- when an identity no longer resolves, or now resolves to another instrument than its rows were
  stored on;
- when a shared ticker named alone was settled by the user's ledger and the commit also stores
  rows on another of that ticker's instruments: once committed the ledger would hold both, and
  the ticker-only rows could not be told apart again (a file whose rows all go to the one
  instrument the user holds commits);
- when a ticker is named with an identifier in one row, for an instrument that does not hold the
  ticker (a tentative choice), and alone in another row that went to an instrument which is not
  a line of the same security: one holding would be split in two. The row with the identifier
  counts whether the commit stores it or the ledger already has it (an export that repeats
  earlier rows). A ticker-only row on a sibling line that holds the ticker is that line's row
  and is not refused;
- when a statement names one position twice and the two fit different lines.

A stored row is still recognised when the same file is uploaded again after its ticker became
shared: the row with the same import identity is on an instrument every ticker of the row names,
so it is a duplicate, not a conflict. More generally, a row whose import identity is in the
ledger is compared by what the file states, not by what the catalogue would choose today: when
the catalogue would put it on another instrument than the stored row's, it is still that row
again if it names its instrument exactly as the import row that stored the transaction did
(`statesStoredInstrument`, read from that row's staged copy; keys, alias order, and empty fields
aside). The catalogue's choice can change when the user comes to hold another line, a ticker is
attached, or a ticker becomes shared; the file did not change, and the row stays where it was
stored. A row that names its instrument differently (a corrected ticker) and resolves elsewhere
is a conflict.

An instrument is one trading line of a security (WP26, replacing WP22's "one security, one
instrument"). An ISIN names a security, not a listing: one fund is often listed twice on one
exchange, quoted in dollars under one ticker and in pounds under another, and a broker holds the
two as two positions with two prices. So an instrument is identified by its ISIN and the currency
it trades in, and within a broker that gives contract ids, by the contract id:

- Instruments that hold the identity's ISIN are the security's lines. A line that holds one of
  the identity's contract ids is the identity's line.
- Otherwise a line that holds another contract id of the same broker is never chosen (it is
  another contract there). Of the rest, the line holding the identity's FIGI or CUSIP, or the
  broker's own ticker for it, is chosen; a broker's ticker names one line within that broker
  whatever currency a row of it states (a distribution paid in the fund's currency on a line
  quoted in pence).
- A FIGI or CUSIP names one listing. One held by another instrument than the one chosen, or
  than the new line about to be made, is `CONTRADICTORY`: a contract id on one line with a
  sibling line's FIGI is refused, and a listing's identifier is never copied onto a second line.
- Otherwise the currency the row says the line trades in decides (`lineCurrency`: a minor unit
  counts as its major currency, so a line quoted in pence and one in pounds are one line). Only a
  trade says it: a purchase or sale is priced in the line's currency, while the currency on a
  dividend, tax, or transfer row is what was paid or valued in. The commit passes
  `lineCurrency: null` for every row that is not a `BUY` or a `SELL`, and such a row neither
  picks a line by currency nor states one, for an instrument with an ISIN or without (an
  instrument such a row creates has no currency). One line in the stated currency is the line. With
  none, the identity claims the single line that states no currency, holds no contract id, and
  is not known under another ticker, and that line's currency is then recorded; otherwise it is
  a new line. A line of unknown currency never takes rows of a stated currency in any other way,
  so a line that later states its currency cannot draw away rows stored earlier.
- An instrument that states no currency learns it from the first row that says what it trades
  in and names it on evidence (not from a tentative choice).
- Several lines in a trade's currency are told apart by the ticker the trade names (a trade is
  how a line comes to be held), then by the one line the user holds, then by age.
- With no currency stated, every line that can be the identity's is a candidate, and a
  security's one candidate is the line. Of several, the lines the user holds come first: those
  their ledger already has rows on, and those the commit's own trades name by ISIN
  (`commitLines`: a dividend that comes before its line's first trade in one file finds that
  line). A row that states no line is of a line its user holds, so a ticker that names a line
  they do not hold decides nothing while they hold one line; another user's import may have
  attached it since. The ticker tells the held lines apart, or all of the lines when the user
  holds none; then the single held line; then age (the oldest, which no later import can
  change). A broker's own ticker for a line comes before all of this, for every user of that
  broker.
- An identity with a contract id that matched nothing joins a line only on evidence of that line
  (the listing's identifier, the broker's own ticker for it, or the single line in its stated
  currency); otherwise it is a new line, because its contract id would be attached and names
  one line exactly. It never claims a line of unknown currency.
- When no line can be the identity's, it becomes a new instrument with the same ISIN. Only the
  first line holds the canonical ISIN alias (aliases are unique); every line holds the ISIN in
  its own field, which the lookup also reads.
- A line chosen by the user's own ledger, by age, or as the single line for a row that states no
  currency and does not name it by its ticker is `tentative`: the row is stored on it and no
  alias of the identity is attached. A choice by the user's own ledger or by age writes nothing
  at all: a guess between lines never becomes a claim another user's lookup reads. The single
  line of a security still records, as for any instrument, that a ticker of the identity which
  another instrument holds names two instruments.

A commit resolves the instruments its new trades name by ISIN before any other row
(`resolveTradedLines`), in row order, so a dividend that comes earlier in a file than the first
trade of its line is matched after that line exists. A row that repeats the import identity of
an earlier row of the commit is left out of this pass, as the commit will store only the first.
The pass notes the import identity of every row of every file, so a row of a later file that
repeats one is left out too. A file with dividends of a line and no trade of it at all, loaded
before any file that trades the line, puts those rows on whichever line the rules above pick;
that is a limit (`docs/PLAN.md` "WP26").

Each line has its own market link, and resolution looks for its listing in the line's own
currency (which listing it keeps follows "Market Data" as for any instrument; a link an admin
set by hand is not changed).
The diversification page's concentration figures count the lines of one ISIN as one security
(`mergeLinesOfSecurities`): the row shows the security's whole value under its larger line,
which is the line it links to, and the stock and fund shares add each line under its own
classification. Holdings and allocation show each line.

Files from different brokers still meet on one instrument when they name the same line. The ISIN
is what lets them: Trading 212 rows, Hargreaves Lansdown and Aviva rows, Interactive Brokers stocks,
ETFs, and mutual funds (from the statement's Security ID when its check digit agrees), and Schwab
instruments whose profile gives one all carry it. The second broker's file resolves to the first's
instrument by the ISIN, whichever was imported first, and attaches its own aliases (a contract id,
a FIGI, its spelling of the ticker with or without an exchange: `ABC.B`, `ABC B:NYSE`); the name
is never compared. `findInstrumentByIdentity` in `src/lib/ledger/instruments.ts` lists the rules in
order. A broker's contract id (an Interactive Brokers conid, never reused for another security)
is authoritative within that broker:

- It finds its instrument when the identity's ISIN is new to the catalogue. The ISIN is attached
  when the instrument has none (an instrument a statement created before statements gave stocks
  their ISIN gains it), and left off when it has another: an identifier change the contract
  lineage spans keeps one instrument, and the catalogue keeps the first ISIN.
- An ISIN (or FIGI) that names one instrument and a contract id that names another are a
  contradiction: the commit is refused. This is what a catalogue that already holds one share
  twice (one copy known by contract id, one by ISIN) gives; an import cannot merge such twins, and
  there is no merge tool yet.
- An instrument found only by a symbol that already holds a different contract id of the same
  broker is another security reusing the ticker: a new instrument is made, and the first keeps
  its contract id.

Two strong identifiers (ISIN, CUSIP, FIGI) that name two instruments which are not both lines of
the identity's ISIN are ambiguous and refused, as is one that disagrees with what its instrument
already holds. An instrument with no identifier
it could be found by again (no ISIN, CUSIP, or FIGI and no alias) is refused rather than created.
Everything written to the shared catalogue passes `checkInstrumentIdentity`
(`src/lib/ledger/identifiers.ts`) first: symbol, ISIN, and name as before, CUSIP and FIGI with
their check digits, exchange, currency, and asset type by their code shapes, and each alias by its
source (canonical or a catalogue broker), its type (the ones the importers write: canonical
`isin`, `cusip`, `figi`, `symbol`; a broker's `symbol`; Interactive Brokers' `conid`), and the
shape of its value. Correction files are checked whole when parsed, before any row is classified.
The check runs on the normalised identity (`normalizeInstrumentIdentity`: symbol and name trimmed,
ISIN, CUSIP, and FIGI trimmed and upper-cased, an empty field absent) and returns it, and
`resolveInstrument` looks up, attaches, and stores exactly that identity, so the catalogue never
holds text other than what passed (a padded symbol alias, a name ending in a line break).
`findInstrumentByIdentity` normalises the same way. Exchange, currency, asset type, and alias
values have no normal form and must be of their shape as given.

When an import attaches an ISIN or FIGI to an instrument that had none of that kind (an instrument
first known by a contract id), its market link is made due again (`nextAttemptAt` set to its
`checkedAt`, unless it is `MANUAL` or `NO_MARKET_DATA`) and its revision is incremented, so
resolution searches by the new identifier and a resolution built from facts read before it does
not publish (see "Market Data"). The step is `markMarketLinkDue` in
`src/lib/ledger/instruments.ts`; it writes the instrument's row first, in the lock order every link
writer uses.

Two listings of one ISIN at one broker (two contract ids) are two instruments (WP26); before, they
resolved to one. A deployment loaded by an earlier build keeps its merged instruments until the
steps in `docs/DEPLOYMENT.md` "Before upgrading: lines of one ISIN merged by an earlier build" are
taken, because the merged instrument still holds both contract ids and each finds it.

Pages and routes name an instrument by the user's **instrument token**, their instrument blind
index (`src/lib/ledger/instrument-token.ts`), never by its catalogue id, which would name a
holding in the hosting platform's access log. Services put `instrumentToken` on the rows links
are built from; `/holdings/[instrumentToken]`, `/api/analytics/classifications/[instrumentToken]`,
`/transactions?instrument=<token>`, and the diversification editor's `?edit=` resolve it in the
request from the user's own rows (a transaction in the instrument, else their classification
override). A token that names nothing of the user's answers exactly as an unknown id did.

## Multi-user Isolation

All private records are scoped by `user_id`, and every route and service intersects what it
is asked for with the signed-in user's own rows. There are no per-user broker or aggregator
API keys; a future live connection uses platform credentials (`docs/PRIVACY_MODEL.md` "Future
live connections").

## Ledger Loader

`src/lib/ledger/loader.ts` is the one module through which valuation, analytics, and the
market-data callers read a user's private rows: accounts, transactions (the whole ledger in
stepper order: trade date, then id; ids are made in creation order and bound to each row's
ciphertext, so a writer cannot reorder same-instant rows through the plaintext `createdAt`),
broker position evidence and newest complete evidence per account, the newest reconciliation run, classification overrides, first trade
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
  same data key. Each live session wraps it once more, under that session's random key
  (`data-key:session`), in its `Session` row; the session key exists only in the cookie.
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
| `ImportBatch` (`import-batches.ts`) | id, userId, rawPayloadId, status, source, counts (including `heldOutCount`), timestamps | file name and, for an upload, the statement summary (`payload`) | | source, rawPayloadId |
| `ImportRow` (`import-batches.ts`) | id, batch id, row number, disposition, transaction link, createdAt | canonical row, errors, dedupe key (`payload`; bound to the batch owner) | | batch id, row number, disposition |
| `Transaction` (`transactions.ts`) | id, userId, accountId, batch and payload ids, source, type, tradeDate, timestamps | instrument id, currency, quantity, price, the price's currency (only when not the row's), amount, fees, taxes, FX rate, settle date, external id, description, metadata, dedupe key (`payload`) | `importIdentity` (unique per user and account), `instrumentIndex` | accountId, type, tradeDate, source; both indexes recomputed |
| `BrokerSnapshotSet` (`broker-evidence.ts`) | id, userId, accountId, rawPayloadId, source, asOf, positionsComplete, cashComplete, createdAt | every position (instrument id, quantity, market value, currency) and cash balance (currency, balance) (`payload`) | | accountId, source, asOf, both completeness flags |
| `ReconciliationRun` (`reconciliation-runs.ts`) | id, userId, status, asOf, createdAt | tolerance and every item, each naming the snapshot set that supplied its evidence and the day the ledger was taken as of (`payload`) | | status, asOf |
| `UserInstrumentClassification` (`classifications.ts`) | id, userId, updatedAt (the editor's version) | instrument id and the five override fields (`payload`) | `instrumentIndex` (unique per user) | the index is recomputed |
| `UserListingChoice` (`listing-choices.ts`) | id, userId, revision (the editor's version), createdAt, updatedAt | instrument id, the choice (`LISTING` with provider and symbol, or `NO_MARKET_DATA`), origin, the user's check at choice, chosenAt (`payload`) | `instrumentIndex` (unique per user) | the index is recomputed |
| `TransferDecision` (`transfer-decisions.ts`) | id, userId, kind (`LINK` or `DISMISSAL`), createdAt | for each end, the row's account id and dedupe key and the trade date, currency, and amount it had when the decision was made; a copy of the kind (`payload`) | a link: `outEndIndex` and `inEndIndex` (each unique per user); a dismissal: `pairIndex` (unique per user) | kind; every index is recomputed from the sealed names |
| `ValuationSnapshot` (`valuation-snapshots.ts`) | userId, buildId, engineVersion, build and compute times, the build lease, lastFailedAt | base currency, time zone, date range (`meta`); the three blobs (`summary`, `accountDays`, `positionDays`), each its own column, bound to the build id | `inputsHash`: the keyed inputs fingerprint | engineVersion and inputsHash (in `meta`; a build without the inputsHash copy reads as stale) |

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
  key>`), content identity (the SHA-256 hex of the upload), transfer end (a ledger row's
  account id and dedupe key) and transfer pair (both rows' names, in order).
- **Queries on encrypted fields.** Filters, ordering, and paging run in the database on
  plaintext metadata and blind indexes wherever they can (the transactions register pages on
  trade date and id, filters on account and the instrument index (or an instrument token), and decrypts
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
minification), a code only in known shapes, and stack location only. Id fields are an allow-list
(`userId`, `sessionId`, `runId`, `batchId`, `accountId`, `buildId`, `rawPayloadId`) whose values
must be UUIDs or cuids; any other key ending in `Id` is refused. `log.debug` writes unrestricted
detail outside production, and in production only for a user whose debug window verifies.

- **Console guard.** Code outside `src/` still prints through `console`: Next.js prints an
  error that escapes a page or route with its message, and libraries print warnings. In
  production `src/instrumentation.ts` calls `installConsoleGuard()` at server start, which
  replaces every function-valued property of the console (`dir`, `dirxml`, `table`, and
  `assert` included), so every console call becomes one `console.redacted` line (method, argument count, `safeError` of the
  first error); `onRequestError` adds `next.request_failed` with the route type. Outside
  development Prisma's own error log is an event logged without its message (`db.client_error`).
- **Always-on events** carry ids, counts, durations, and statuses: authentication outcomes,
  `ledger.follow_up` (the market-data and valuation statuses after an import commit or
  rollback, and any failure it absorbed), `valuation.recompute`, `market_data.cron_run` and
  `market_data.cron_refused`, `analytics.page_failed` and `analytics.section_failed`.
- **Log canary** (`tests/integration/log-canary.test.ts`). In production mode with the guard
  installed, one canary-laden user is driven through every API route method and page loader in
  `src/app` (the list comes from the tree, each route's methods from its module's exports, so a
  new route or handler fails the test until it is driven)
  and through forced failures: malformed, uncompressed, non-text, oversized, and bomb uploads, a
  several-account statement, a malformed commit body, and malformed evidence, Prisma and real Postgres errors
  whose messages embed canaries, a Decimal error, a decrypt failure, and an integrity failure.
  stdout, stderr, console, and every outbound request (a recording `fetch`; `http`/`https` are
  tripwires) are captured; no canary, key, cookie, recovery code, or server secret may appear,
  every line must be a structured log line, every API response must be private, no-store, and
  no catalogue instrument id may appear in any request path, query string, or rendered link.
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
  password change, recovery, and sign-out everywhere bump `sessionEpoch` (updating the user row
  first) and delete every session row in the same transaction. An unknown email runs the same scrypt derivation as a
  wrong password. Stored parameters weaker than the default are re-wrapped at the next
  sign-in. Sign-in and recovery refuse a stored public key the private key does not give
  (`PublicKeyMismatchError`). `reissueRecoveryCode` (Settings, `POST /api/auth/recovery-code`)
  re-checks the password in the known-device throttle lane and re-wraps the data key under a new
  code, conditional on the old recovery wrapping; the one-time code screen continues only after
  the user types the code's last two groups back.
- **scrypt gate** (`scrypt-gate.ts`). At most two password derivations run at once for
  anonymous work (unknown-browser sign-in, the unknown-address decoy, sign-up), plus one slot
  for callers who proved something (a known-device sign-in, the signed-in re-checks, recovery
  after the code verified). A trusted caller names its account and never holds two slots for
  it. A caller waits at most 250 ms (general callers at most eight waiting; trusted callers in
  their own list of four, one per account), else gets 429 with `Retry-After: 1`, before any
  throttle counter changes. Per process; the platform's
  per-address rate limit is configured on the deployment (`docs/DEPLOYMENT.md` section 6).
- **Sessions** (`session-token.ts`, `session-store.ts`, `session.ts`). Sign-in creates a
  `Session` row holding the data key wrapped under a random session key (`data-key:session`)
  and sets a JWE cookie (`dir`, `A256GCM`, keyed by HKDF of `AUTH_SECRET`; `HttpOnly`,
  `SameSite=Lax`, seven days, `Secure` and `__Host-` prefixed in production) with the user id,
  session id, epoch, and session key. Each request opens the cookie, loads the row (refusing a
  missing one and refusing and deleting an expired one), unwraps the data key, checks the epoch
  (deleting the row when it is stale), and proves the key by unwrapping the user's private key.
  `createSession` locks the user row `FOR SHARE` and refuses (`SessionEndedError`, 409) unless
  the epoch is still the cookie's, so a sign-in overlapping an ending leaves no row; it keeps at
  most twenty live rows per user, oldest deleted first. Sign-out deletes the row; sign-in
  sweeps the user's expired rows; the daily cron deletes all expired rows by expiry alone. A
  cookie forged with `AUTH_SECRET` alone names no row or a row it cannot unwrap. The role used is
  the row's. `AUTH_SECRET` protects cookies only: rotating it signs everyone out and loses
  nothing.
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
  default, at most 120), with `User.debugTag`, a keyed tag over the user id and the end (blind
  index `debug-window`), becomes the context's `debug` flag only when the tag verifies and the
  window ends at most 120 minutes ahead.
- **Cross-site requests.** `src/proxy.ts` (Next.js 16's middleware) refuses every
  POST, PUT, PATCH, or DELETE under `/api/` whose `Origin` is missing or is not the
  deployment's own origin (`src/lib/security/origin.ts`). The export (`GET /api/export`) answers
  only when `Sec-Fetch-Site` is `same-origin`, so a link elsewhere cannot make a signed-in browser
  save it.
- **Security headers** (`src/lib/security/headers.ts`). The proxy runs on every page and API
  request and sets the Content-Security-Policy: pages get a per-request nonce with
  `'strict-dynamic'` (Next.js reads the nonce from the request's CSP header and puts it on its
  inline scripts; the root layout awaits `connection()` so every page renders per request), and
  `style-src 'unsafe-inline'` for React's style attributes; API responses get a policy that loads
  nothing. `next.config.mjs` adds `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: same-origin`, `X-Frame-Options: DENY`,
  `Strict-Transport-Security: max-age=63072000; includeSubDomains`,
  `Cross-Origin-Opener-Policy: same-origin`, and a `Permissions-Policy` that grants no camera,
  microphone, location, payment, USB, serial, Bluetooth, or topics to every response.

## Inline Jobs And The Cron Route

There is no background worker or job queue. Everything that touches a user's data runs inside that
user's request (or an operations script); the only scheduled work is the shared market-data
refresh, and it reads no user's rows. The cron route also deletes expired session rows
(`sweepExpiredSessions`): a delete by expiry time alone, needing no key and reading no row.

- **Market data** (`src/lib/market-data/jobs.ts`). `runScheduledMarketData` prunes retained
  fetch bodies, fills FX gaps, and fetches due listings. It resolves no symbols: resolution
  cross-checks candidates against a user's trades, so it runs only in that user's request.
  `backfillNewInstruments(deps, facts)` takes the signed-in user's instrument facts (loaded
  through the ledger loader by the caller): when one of the user's instruments has no market
  link, or a link that is due (`linkIsDue` in `resolution.ts`: an unresolved, failed, or
  unverified link whose retry day has come, or a resolved one carrying a retry day), it resolves
  those links against the user's trades and backfills listings that still need their history; otherwise it makes no
  request. Since WP32 phase 1 only the command-line import (`scripts/import-statement.ts`
  without `--no-backfill`, through `importStatementFiles`) calls it; the import commit route
  counts instead (see "Valuation" below). Both run under a time budget
  (`src/lib/market-data/budget.ts`, 210 s and 10 s, each with a 4 s reserve; the cron's 210 s lets one daily run refresh at least 135 listings, one at a
  time at least `MARKET_DATA_MIN_INTERVAL_MS` (250 ms by default) apart and allowing about 1.25 s
  for each request and its transaction, inside the route's 300 s platform limit) and the interactive HTTP policy (no minute-long 429 back-off). A budgeted
  run checks before each instrument resolution, each of its candidate fetches, the FX pass, and
  each listing fetch, stops cleanly when the budget is spent, and reports `budgetExhausted` with
  the deferred counts; what did not start stays due. A unit already started is never interrupted,
  so a slow provider can overrun by one unit (a candidate fetch with the run's one FX request it
  may make). An instrument whose candidates were not all fetched has an incomplete comparison: a
  usable link is kept and a candidate already taken is published, each retried the next day, as
  after a provider failure; with neither, nothing is written, the instrument stays due
  (`deferred`), and the next run compares it from the start. The run's first instrument is the
  exception: it had the whole budget, so another run of the same length would stop at the same
  place and no later instrument would ever start. It is recorded with what was tried
  (`UNRESOLVED` or `PRICE_CHECK_FAILED`) and tried again the next day. Listings go benchmarks
  first, then stalest first. Inside a user's request every market-data transaction runs under
  `REQUEST_TRANSACTION_OPTIONS` (5 s to get a connection, 30 s to run) so that the transactions
  after a run's last provider request fit the route's duration; the cron and the command line
  keep `TRANSACTION_OPTIONS` (30 s and 120 s).
- **Cron route.** `GET /api/cron/market-data` with `Authorization: Bearer $CRON_SECRET`
  (refused with 503 while `CRON_SECRET` is unset, 401 on a wrong secret; constant-time
  comparison) runs `runScheduledMarketData` and answers counts and statuses only: no symbols,
  user ids, or provider messages. It is safe to call repeatedly: FX fetches only missing days,
  and a scheduled run skips listings fetched in the last six hours, so a call after a `PARTIAL`
  one continues with what is still due. It touches shared reference data only (an integration
  test runs it through a recording client and fails on any private table) and rebuilds no
  one's valuation. On Vercel it runs once a day (`vercel.json`, 05:00 UTC, within the hour on
  Hobby); a missed run only delays that day's closes to the next run.
- **Prepare.** `POST /api/market-data/prepare` (signed in) runs one short budgeted step (16 s,
  4 s reserve: time for one instrument's whole identifier pass at the providers' pace, since an
  instrument cut short is not compared in full) of `prepareMarketData` for the session user: resolve the user's pending
  instruments against their own trades (with the FX fill), else backfill listings whose stored
  history does not yet reach back to their need (with the FX fill only when FX itself still needs
  one, so repeated calls make no needless request), else fill FX alone when it still needs a
  full-range fill (`fxFillPending`). It answers `{ status: "WORKING" | "DONE" | "DISABLED",
  instrumentsPending, listingsPending, fxPending, run, valuation }` and is not DONE while only FX
  is outstanding; once nothing is left it rebuilds the valuation if its inputs changed. The import
  form calls it after a commit, showing progress, until it is done or for at most five minutes
  (`PREPARE_MAX_MS` in `ImportForm.tsx`, WP32 phase 1; at the bound it stops waiting for the call
  in flight, which still finishes on the server). The Instrument prices page and the analytics
  pages call it on open when instruments are pending (below). A listing that keeps failing
  backs off and stops counting, so the loop ends; a rate limit, or an FX fill this call made that
  failed or came back incomplete, answers DONE for now.
- **Page-open price refresh (WP30).** `POST /api/market-data/refresh` (signed in) reads the
  session user's instrument ids and listing choices through the ledger loader, turns them into
  shared listing ids (`openRefreshScope`), and runs `refreshOnOpen`: the price top-up of those
  listings and the FX fill under a 20 s budget (`OPEN_REFRESH_BUDGET_MS`, 4 s reserve) and a
  request's transaction limits; see "Price Top-Up on Open". It answers `{ status: "DISABLED" |
  "COMPLETE" | "PARTIAL", listingsUpdated, instrumentsPending, valuationStale }` and never
  rebuilds: `valuationStale` (the stored build no longer matches its inputs) tells the page to
  ask for one unforced rebuild, and `instrumentsPending` (counted only when a cheap look at the
  links says some may be due) tells it to drive `prepare`. A rate limit or a spent budget answers
  `PARTIAL` with 200; an error answers 500 without details and the page shows nothing.
- **Valuation** (`src/lib/valuation/jobs.ts`). `rebuildAfterLedgerChange` runs after an import
  commit and after a rollback (rebuild only). The commit route (WP32 phase 1) asks for
  `{ backfill: false, countPending: true }`: no market-data request, only the count of the user's
  pending instruments by the page-open refresh's rule (the cheap look at the ledger's instrument
  ids, then `pendingInstruments`, the resolver's own rule, over the user's facts only when one
  may be pending), then the rebuild. `afterCommit.marketData` is `{ status: "ON_NEXT_VISIT" |
  "NOTHING_TO_DO" | "DISABLED", instrumentsPending }` or `{ status: "FAILED" }` (DISABLED with
  market data off or demo data on, where no page prepares anything). With instruments pending the
  import form says the user can leave: its prepare loop matches them while the user stays, and the
  next page opened prepares them otherwise. The command-line import keeps its in-request backfill
  (`{ backfill: true }`: backfill first, with the user's facts, so the build can use new closes,
  then the rebuild). It never throws: the ledger change already
  stands, and the route answers the follow-up's statuses as `afterCommit` / `afterRollback`. The
  ledger-changing scripts (corrections, Snowball import, Aviva statements, rollback,
  empty-account deletion)
  rebuild the same way after `--commit`, without the market-data backfill.
- **Update now, and the automatic update.** `POST /api/analytics/recompute` rebuilds inline and
  answers `{ result: { status: "BUILT" | "SKIPPED_UNCHANGED" | "BUSY", runId? }, valuation }`,
  where `runId` is the stored build's id and `valuation` is what `GET /api/analytics/status`
  returns (state, run id, build time, valuation date, latest price date; no job ids). With no
  body (the "Update now" and "Build valuation" buttons) the rebuild is forced. The body
  `{ "force": false }` rebuilds only when the inputs' fingerprint differs from the stored
  build's, so a valuation another tab or request already made current answers
  `SKIPPED_UNCHANGED` after one fingerprint read; any other body is refused (400, or 415 when
  it is not JSON) before anything is built. `BUSY` means another request's build holds the
  user's build lease; the client then polls the status route until that build is stored. A
  failed build answers 500 without details, keeps the previous build, and records the failure
  (the trust strip shows FAILED).

  The cron cannot rebuild anyone's valuation (it holds no user's key), so the browser starts
  the rebuild. Since WP30 a page first refreshes prices: `AutoValuationUpdates` (in the
  analytics shell, and since WP32 phase 1 around the Instrument prices page when it opens with
  instruments the user holds still being matched; that page then reads its rows again once the
  flow settles, through `usePageOpenPrices`, and starts no rebuild of its own) posts `POST /api/market-data/refresh` once per page load and at most once per
  tab every 10 minutes (`PRICE_REFRESH_THROTTLE_MS`, `sessionStorage`), drives up to four
  `prepare` steps when instruments are pending (a step that builds refreshes the page), and
  only then lets the rebuild start; while either runs, the evidence strip reads
  "Prices at <date> · updating". It says so for at most 45 s for the refresh
  (`PRICE_REFRESH_WAIT_MS`) and 90 s in all for the prepare loop (`PREPARE_ON_OPEN_MAX_MS`, after
  which no step starts); the requests are not abandoned, and the automatic rebuild is decided
  when they have answered. The rebuild below waits for that, so a page open makes one build,
  with the new closes. A prepare step that built is that build: no rebuild follows, whatever
  state the page opened in. An answer saying the valuation is now stale, or a prepare step that
  stored prices, starts exactly one unforced rebuild on a page that opened CURRENT or STALE alike
  (outside the two-minute throttle, since the refresh's own throttle bounds it; never on FAILED
  or UPDATING). A failed refresh shows nothing and the page goes on as if prices had not
  changed. Then an analytics page that opens on a STALE valuation, or on NOT_BUILT while the
  ledger has transactions, renders the stored figures at once and sends the unforced request
  from the client (`useValuationUpdate` in `src/components/analytics/shared/UpdateNow.tsx`),
  says in its notice that newer prices and ledger activity are being included and which date
  the figures shown run to, and refreshes the page when the build is stored. It reads stored
  prices only, never fetches market data, and is never started on FAILED, UPDATING, or CURRENT,
  on demo data, or where valuations are unavailable. Each page load makes at most one automatic
  attempt, and a tab makes none within two minutes of its last (`sessionStorage`; a browser that
  blocks it is limited to one per page load), so a build that leaves the valuation stale again
  (the cron writing closes meanwhile) starts no loop. When an automatic attempt fails, or is
  held off, the page offers the manual button with the same failure text as before.
- **Reconciliation** runs inline on demand (the Reconciliation page's button and
  `POST /api/reconciliation`). Nothing is scheduled. The newest 20 runs per user are kept.

## Deployment

Production runs on Vercel (Next.js functions in one region, Fluid compute) with Neon Postgres.
`docs/DEPLOYMENT.md` is the runbook and records which platform facts are verified from
documentation, which locally, and which only the first deployment can confirm.

- **Connections.** The application uses the pooled connection (`DATABASE_URL`, Neon's PgBouncer
  in transaction mode); the Prisma CLI uses the direct one (`DIRECT_DATABASE_URL`) because
  `prisma migrate deploy` takes a session advisory lock. Nothing in the application needs
  session state: transactions (including the serializable commit and its `FOR UPDATE` locks)
  are interactive transactions, the build lease is one conditional upsert, and raw queries are
  single statements. The Postgres integration suite passes through PgBouncer in Neon's mode.
  The Prisma generator targets Vercel's runtime (`rhel-openssl-3.0.x`) as well as the local
  machine.
- **Migrations on deploy** (`vercel.json` build command `npm run vercel-build`):
  `scripts/deploy-migrations.ts check`, `next build`, then `apply`. `decideMigration`
  (`src/lib/deploy/migration-gate.ts`) migrates only a database it can identify through
  `PRODUCTION_DATABASE_HOST`: production only on that host over a direct connection
  (`DIRECT_DATABASE_URL`, or the Neon integration's `DATABASE_URL_UNPOOLED`), a preview only on
  its own database, never production; it refuses what it cannot tell, and Prisma's output is
  redacted. A failed migration fails the build, so no deployment is created. Migrations must be
  backward compatible with the code they replace (expand, then contract).
- **Durations.** Each heavy route exports `maxDuration` (cron, commit, rollback, export 300 s,
  the commit's worst case before its answer being 220 s since it no longer backfills;
  prepare 245 s; discard 180 s; preview, recompute 120 s), derived from `LEDGER_TRANSACTION_LIMITS`,
  the market-data budgets, and measured times; `src/lib/deploy/__tests__/platform-config.test.ts`
  checks each against its worst case and the Hobby maximum.
- **Cron.** One daily run of `GET /api/cron/market-data` (`vercel.json`); see "Inline Jobs And
  The Cron Route".
- **Environment checks** (`src/lib/env.ts`, from `src/instrumentation.ts`). A production server
  refuses to start without its secrets (or with a default or placeholder one), without
  `DATABASE_URL` or an https `APP_URL`, with demo data on, or as a preview on the production
  database. Messages name variables only. `next build` needs no secrets.
- **Sizes.** Request bodies stay under the platform's 4.5 MB (uploads 4 MiB + 64 KiB); every
  buffered response is bounded (lists at most 500 rows, the preview at most 500 rows and 500
  held-out rows, the commit and rollback their outcome) and the export streams.

## Continuous Integration

`.github/workflows/ci.yml` runs on every push to `main` and every pull request. Each check is a
job of its own and all start at once: `typecheck`, `lint`, `build`, the unit suite as four
shards, the Postgres suite as three shards, and the Postgres files that time database work
(`alone`). The last job, `CI passed`, needs all of them.

- **One type check.** `next build` runs the project's `tsc` over the whole tsconfig project,
  which is the check `npm run typecheck` makes. CI makes it once, in `typecheck`, after
  `next typegen` has written the route types the build would check against; the `build` job
  sets `CI_TYPES_CHECKED_IN_OWN_JOB`, which `next.config.mjs` honours only inside GitHub
  Actions and never on Vercel, so the build compiles, collects page data, and prerenders
  without repeating it. A deployment's build always checks types.
- **Shards.** `--shard=<index>/<count>` takes one shard of a suite. `tests/shards/partition.ts`
  splits the files by measured running time (`tests/shards/weights.json`; a file with no weight
  gets a default, so a stale weight costs balance only), the same way on every machine, and
  `tests/shards/sequencer.ts` gives vitest that split in place of its own split by path hash.
  The number of shards is written once per suite, as the job's matrix.
- **Every test file runs exactly once.** Each shard records the files it ran
  (`scripts/ci/shard-evidence.ts record`), and `CI passed` compares all the records with the
  test files git tracks (`verify`): a file no shard ran, a file two shards ran, a shard that
  never reported, a file that did not pass, or a test that was skipped fails the run (a skipped
  test is not coverage, so CI allows only a skip of a test named in
  `tests/shards/allowed-skips.json` with its reason: today the one test that runs the host's
  `pdftotext`, which the runner lacks). The expected list comes from git, not from vitest's
  configuration or the splitting code.
- **The Postgres suite.** Each run makes its own template database and migrates it from
  nothing, so every run also applies the migrations to an empty database. Each test file then
  runs in a fresh process on its own copy of that template (`tests/integration/setup/`), so a
  file starts from the migrated schema and the rows the migrations seed, whichever files ran
  before it; several files run at once. A run's databases carry its id, are created and never
  replaced, and are dropped by that run only, so two runs against one Postgres do not meet. A
  run that is killed outright leaves its databases behind; recreating the throwaway Postgres
  clears them.
  Every file still refuses any database but its own (`isTestDatabase`,
  `tests/integration/helpers/test-database.ts`). `TEST_DATABASE_URL` names `portfolytics_test`
  as before; the run uses its address and credentials and never opens that database.
- **Files that time database work run alone.** `analytics-latency.test.ts` holds each page to
  its target and falls back to a looser bound on a busy host, and `market-data-top-up.test.ts`
  holds a claim and its writes to a bound. They run one at a time with nothing beside them (the
  list in `tests/integration/setup/alone.json`): the script's second phase, and CI's `alone`
  job on a Postgres with default settings on disk, as the whole suite used to run. The other
  Postgres jobs use a memory-backed server with crash safety off; no test in them observes
  durability, and locks, isolation, and serialization failures do not depend on it.
- **Where the Postgres comes from.** Run from the host, `scripts/test-integration.sh` starts a
  throwaway server in docker on a free local port and removes it when the run ends, on success,
  failure, or a signal; the server also stops itself after an hour, so a run killed outright
  leaves nothing for long. Given `TEST_DATABASE_URL` it uses that server and starts none, which
  is what CI's database jobs do with the server they start in the background.
- **Retries.** A failed test gets one more attempt only if it is a component test (the
  `components` project in `vitest.config.ts`: every `.test.tsx`, all of them rendering pages in
  jsdom, which time out on a busy machine) or a Postgres test marked `TIMED`
  (`tests/integration/helpers/timed.ts`: the page-latency test and the upload test that bounds
  a refusal's time). Nothing else is retried, because a second attempt would hide an
  intermittent fault, a race above all. `tests/shards/retry-reporter.ts` prints every retry
  that was needed and makes it a warning on the commit in CI.
- **What is kept between runs.** Only `node_modules`, under a key of the runner image and its
  version, the exact Node version, `package.json`, and the lockfile, so any change to what an
  install depends on is a plain `npm ci`; a tree without Prisma's engines is not kept, and the
  Prisma client is generated in every job and never taken from it. No test result is kept, and
  neither is `tsc`'s incremental state: restored from an earlier commit it can miss an error a
  cold check reports (when a file stops declaring a global, for one), so the type check is
  always cold.
- **The gate.** `CI passed` always runs and fails unless every job it needs succeeded and the
  shard records are complete. `deploy.yml` deploys a commit only when a run of `ci.yml` for a
  push to `main` succeeded on it and that run's `CI passed` job succeeded.
  `src/lib/deploy/__tests__/ci-workflow.test.ts` holds these properties of the two workflow
  files.

Measured on GitHub's hosted runners on 2026-12-07. Before the split, the last twenty green
runs took 111 to 184 s, about 155 s in the middle: two jobs, one after the other inside each
(`npm ci` 13 s, typecheck 17 s, lint 17 s, unit tests 49 s, build 28 s of which about 18 s was
the repeated type check; and the Postgres suite 77 s after 37 s of setup). After it, six runs of the pull request that made
the change took 70, 106, 61, 90, 57, and 78 s. The 57 s run is what a run costs when nothing
goes wrong: about 8 s to install from the kept `node_modules`, then typecheck 21 s, lint 13 s,
build 16 s, a unit shard 13 to 19 s, a Postgres shard 14 to 18 s, the files that run alone 20 s,
and `CI passed` 8 s after the slowest job. The slower runs were slower for reasons outside the
workflow: in two of them GitHub reported some finished jobs complete 20 to 45 s after their last
step (never more than 4 s in the runs before the split or in the other four), one waited 24 s
for runners, and in most a runner or two took twice as long as the rest to install. A run is as
slow as its slowest job, so twelve jobs meet such a delay more often than two did, and more
shards would not make a run much faster: the longest single test files (`market-data.test.ts`
at about 15 s, `statement-upload.test.ts` at about 14 s), the 21 s type check, and the 15 s of
lint and of build are what is left.

Three audits of the slowest test files found no large duplication between tests, and no test
was removed. What they found and what was not done: five tamper tests in
`vault-integrity.test.ts` whose cases `vault-tamper.test.ts` also makes (about 0.2 s);
read-only component tests that each render the same page again (a few seconds of CPU across
`performance`, `overview`, `holdings-view`, and `diversification/view`); the 2,600-row commit
in `statement-upload.test.ts`, where 2,001 rows cross the same chunk boundaries; and the
synthetic demo fixture, whose module evaluation each importing test file pays.

## Installable App

A browser can install the app to a home screen or a dock, where it opens in its own window
with the app's icon. That is all installing does.

- **Manifest.** `src/app/manifest.ts` is served at `/manifest.webmanifest` and linked from every
  page by Next.js. It gives the name, `display: standalone`, the start URL and scope `/`, the
  page and header colours, and three PNG icons (192 and 512 pixels, and a 512 pixel maskable
  one). It names nothing about a user and declares no shortcuts, share target, or file handlers.
- **Icons.** `src/lib/ui/app-icons.ts` lists them; `scripts/make-app-icons.ts` renders them from
  the brand mark in `src/app/icon.svg` into `public/icons/` and `src/app/apple-icon.png` (the
  home-screen icon on iOS, opaque to every edge). The files are committed; run the script
  after changing the mark or its colours.
- **iOS.** The root layout's `appleWebApp` metadata gives the home-screen name and the default
  status bar, and its `viewport` export the bar's colour.
- **No service worker, no offline.** Every page still renders per request and is sent
  `private, no-store`; an installed app without a network shows the browser's offline page. A
  service worker that cached a page or an API response would keep decrypted figures on the
  device, against `docs/PRIVACY_MODEL.md` "Rules for code" 2. A unit test fails if source code
  mentions `serviceWorker` or `public/` holds anything but the icons.
- **Sessions.** An installed app on iOS has its own cookies, separate from Safari's, so the
  user signs in once more there. The session cookie has an expiry, so it survives closing the
  app.
- The proxy does not run on the manifest or the icons (`src/proxy.ts`); the static security
  headers of `next.config.mjs` still apply to them.

## User Export

`GET /api/export` (`src/lib/export/user-export.ts`) gives the signed-in user everything they
own, decrypted for them, read only through the vault repositories and sent with
`Cache-Control: private, no-store`. Its shape is `format: "portfolytics.export/v1"`: the user,
analytics settings, accounts, the whole ledger, every raw payload with its content exactly as
uploaded, import batches with their rows, broker evidence, the stored reconciliation runs,
classification overrides, the decisions about transfers between their own accounts, and the
catalogue instruments and aliases they refer to. Money and
quantities are exact decimal strings. The derived valuation snapshot, key material, and
sign-in throttling state are left out.
`listingChoices` holds each of the user's listing choices (instrument id, choice, origin, check at
choice, `chosenAt`, revision, `updatedAt`), including choices of instruments the ledger no longer
holds; their instruments join `instruments`.

The export is streamed, never held whole: `streamUserExport` writes the document piece by piece
(`src/lib/export/json-stream.ts`), reading the ledger (`pageLedger`, in ledger order), each
batch's rows (`pageImportRows`), and the evidence (`pageSnapshotSets`) 500 at a time and the
uploads one at a time (`listRawPayloadIds`, `getRawPayloadWithContent`), and the route sends it
as a byte stream pulled by the client. Its text is exactly `JSON.stringify(document, null, 2)`
whatever the page size (a test proves it), so the platform's 4.5 MB limit on a buffered response
does not apply. The session is checked before the response starts; a failure after that breaks
the download off (the browser reports it failed) and is logged as `safeError` only. It is not a
point-in-time snapshot: a ledger change made during the download may show only in later
sections.

A refresh that changes closes or FX, a new valuation date, a manual broker snapshot, or a
settings change makes a valuation stale; the next analytics page the user opens updates it by
itself (see "Update now, and the automatic update" under "Inline Jobs And The Cron Route"),
showing the stored figures until the new build is stored. A user with no valuation and some
transactions gets a first build the same way; "Update now" and "Build valuation" remain for a
failed or held-off attempt.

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
  EUR-based), and identifier lookups from OpenFIGI and from Yahoo's search, asked for an ISIN
  (`searchIsin` in `providers/yahoo.ts`). Only tickers, FIGI or ISIN identifiers, and date
  ranges leave the host; nothing about users, accounts, quantities, or amounts does.
  `MARKET_DATA_ENABLED=false` stops all outbound requests.
- Symbol resolution (`candidateSymbols` in `resolution.ts`) fetches at most five candidates
  (`MAX_CANDIDATES`), in this order: up to two unlisted (mutual) fund listings Yahoo's search
  files under the instrument's ISIN (`yahoo_isin`; such a fund has no ticker any price provider
  knows, and Yahoo's own codes of the form `0P0000XXXX` are found only this way); up to three of
  OpenFIGI's listings for the instrument's FIGI (else its ISIN), ranked by the ledger's ticker,
  then the ledger's exchange, then a market that trades in the instrument's catalogue currency
  (`figiCandidates`; ties keep OpenFIGI's order); then the search's other, listed matches
  (`yahoo_isin`) while there is room. OpenFIGI's ISIN listings are narrowed to the instrument's
  exchange and its currency's markets, but one under the ledger's own ticker is always kept (an
  ETF traded in London in dollars is found under its London ticker). The order uses the
  catalogue row and the providers' answers only, never the user's trades, because the link
  stores the candidates in the order tried. When these identifier-derived candidates give any,
  they are the only candidates: the file's symbol is not tried, so no user's prices can make an
  identifier's listing lose to it (WP10). Only when both providers answered with nothing (or the
  instrument has no identifier) are the ledger symbol and its exchange-suffix rewrites tried.
  While OpenFIGI cannot answer (an error), only the search's fund matches are tried (they come
  before its listings either way); after a failed search the file's symbol is not tried.
  Only a symbol of a ticker's shape and an identifier of its shape are requested
  (`src/lib/ledger/identifiers.ts`), whichever provider named the symbol; the search is sent
  only for an ISIN whose check digit agrees, with fixed flags, follows no redirect (a 3xx is a
  failed search), reads at most 256 KiB of the answer, and keeps only the fund, ETF, and equity
  symbols of a ticker's shape among the answer's first six entries. Provider text a shared row
  stores is checked for its shape first: a chart's symbol, currency, exchange code, and
  instrument type, and OpenFIGI's exchange code, security type, and market sector are dropped
  when they do not look like one. The search is the instrument's first request inside the
  resolution unit the time budget admits, goes through the Yahoo rate limiter, counts as a Yahoo
  request, and a 429 stops the run as a listing fetch's does. Its `MarketDataFetch` row has the
  key `search <ISIN>` and a report of the provider's symbols only (`{purpose: "isin-search",
  matches}`). The cron resolves nothing, so it never searches. Once OpenFIGI names the listings,
  the catalogue row takes that name over the first importer's.
- **Every candidate is tried, and the closest passing one wins** (`chooseCandidate`). A
  candidate passes when the resolving user's trade prices fall inside that day's low-high range
  from the provider (median deviation at most 5%, 70% within 15%;
  `src/lib/market-data/cross-check.ts`). The check catches a wrong listing, a pence/pound
  mix-up, and a split error. Two listings of one security on two venues both pass, so among
  passing candidates the one with the smallest median deviation wins, then the smallest median
  distance from the close (`agreesBetter`); a tie keeps the order. When the closest is not the
  instrument's own listing (the ledger's ticker, on its exchange when the instrument has one)
  and an own listing passed within half a percentage point of it on both measures
  (`NEAR_TIE_MARGIN`), the own listing is taken (only one an identifier provider or the file's
  symbol gave, never one the search alone found; the ticker is compared whole, share class
  included, and a ledger ticker written with its venue's suffix, `VUSA.L`, names that listing): the trades cannot tell two venues of one
  security apart, so the holding is priced where the ledger says it is listed and not by
  whichever close happened to fall nearer. The own listing wins outright, whatever the margin,
  over every listing whose check needed a currency conversion when OpenFIGI gave it, every
  priced trade is in its quote currency, and it passed: a trade's price against a
  day's close is noisier than the margin, and without this the choice would turn on whether FX
  rates happened to be stored (with none, a listing in another currency is only unverified).
  The own listing here is the ledger's ticker with its venue when the instrument's exchange
  maps to a Yahoo suffix (`ownListingOnExchangeTest`), and the ledger's ticker on any venue
  when the file states no exchange: the currency the trades were priced in then names the
  line. It still competes with listings in the trades' currency under the margin. A candidate no trade price
  could be compared with (none on a day it has a close, or no FX) is unverified, and is the last
  resort: it is taken, as `RESOLVED_UNVERIFIED`, only when no candidate passed, and never when
  the search alone found it, because a search answer names no ISIN, exchange, or share class.
  Such a link stays `UNRESOLVED`, retried weekly, until a trade price confirms the match. With no
  priced trade at all, the first unverified candidate an identifier provider gave is taken
  without fetching the rest. A link is `RESOLVED`, `RESOLVED_UNVERIFIED`, `MANUAL` (set by an
  admin), `PRICE_CHECK_FAILED`, `UNRESOLVED`, or `NO_MARKET_DATA` (stop retrying). A symbol two
  sources gave is tried once and keeps every source (`Candidate.sources`), and the rules above
  ("an identifier provider gave", "the search alone found") read all of them, not only the first.
  "An identifier provider or the file's symbol" is `TRUSTED_SOURCES` in `resolution.ts`
  (`openfigi_figi`, `openfigi_isin`, `ledger_symbol`, `exchange_suffix`, and an admin's `manual`).
  A listing a user looked up on the review page (`user_lookup`) and one a model suggested
  (`model_suggestion`, WP29) are treated as the search is: never taken unverified, never preferred
  as the own listing, so each wins only by passing the trades and agreeing most closely.
- **Model-suggested listings** (WP29; `SuggestionSource` in `suggestion-source.ts`). When a caller
  passes `resolveInstrumentLinks({ suggest })` and no candidate of an instrument passed, the source
  is asked once, while the budget admits it, and up to `MAX_SUGGESTED_CANDIDATES` (2) of its
  ticker-shaped symbols not already tried are evaluated with the source `model_suggestion`, after
  the catalogue's candidates. The choice is then made over every evaluation. A suggestion that
  passes is published only over a link that is not usable; over a usable one it is reported
  (`evaluated`) and the link is kept. A suggestion that fails the check does not make the link
  `PRICE_CHECK_FAILED`: the status still comes from the catalogue's candidates. Each result lists
  every evaluation with this user's check (`LinkResolutionResult.evaluations`, request-only
  figures, never stored), from which the suggest route builds its evidence without fetching again.
  A suggestion that fails is no verdict on a usable link either: an evaluation whose only source is
  `model_suggestion` never counts as rejecting the linked listing, so a model that suggests the
  linked listing, and fails its check, cannot unpublish the link. The source is not asked about an
  instrument whose identifier pass the budget cut short.
- **Model-suggested listings (WP29).** The `SuggestionSource` is
  `src/lib/market-data/suggestions.ts`. It sends Claude Haiku (`providers/anthropic.ts`) one
  instrument's shared catalogue facts (name, ticker, ISIN, currency, exchange code, asset type, and
  the catalogue brokers whose aliases name it) and reads at most three shape-checked listings. A
  suggestion is only a candidate: it is fetched and cross-checked like any other, and publishes
  only by passing (method `model_suggestion`). Answers are cached for every user in the shared
  `ListingSuggestion` by the digest of the facts and the prompt version: 30 days, a failure one
  day, a rate limit not at all. Each request that answered or failed is audited as a
  `MarketDataFetch` (provider `anthropic`), written after the call. The app sets no limit on
  requests per day: the cache bounds them to one per instrument and set of facts while its answer
  is fresh, and the spend limit belongs on the API key. A
  model request starts only with 25 s of budget left, so the prepare step and the command-line
  import's backfill never make one. With `ANTHROPIC_API_KEY` unset nothing is sent
  (`listingSuggestionsEnabled` in `src/lib/listings/flags.ts`).
- **Retry days** (`nextAttemptAt`). An incomplete comparison is retried the next day, even when a
  listing was taken: OpenFIGI or the search failed, a candidate's fetch failed transiently, or a
  listing that needed conversion had trades it could not convert. Each skipped conversion records
  its reason (`FxSkipReason`, `fxSkipReasons` in `resolution.ts`): the run's FX request failed
  (`request_failed`); the run's one FX request did not ask for the currency, because a later
  candidate needed one the first did not (`not_requested`); or no rate lies within
  `FX_MAX_CARRY_DAYS` before the trade's own date (`no_rate_near_date`; rates near the range's
  start do not count for a later trade, and the cross-check's lookup never carries a rate further);
  or the answer had a malformed entry for the currency, so none of its rates were used
  (`malformed_answer`, `wellFormedFxRates` in `fx.ts`). Each of these is retried the next day, and
  makes the comparison incomplete for the kept-link rule below. A currency the FX provider does not publish
  (`not_published`) is not a failure, and the link is re-checked weekly. The run makes at most one
  FX request, made the first time a candidate needs a conversion it cannot make from stored rates.
  Otherwise a `RESOLVED_UNVERIFIED` link is re-checked after seven days (a later trade may now
  check it), `UNRESOLVED` and `PRICE_CHECK_FAILED` links are retried after seven days, and a
  `RESOLVED` link has no retry day. An unverified link with no retry day (stored before unverified
  links had one) is due at once. `resolve --all` in `scripts/market-data.ts` re-checks every link
  of the named user's instruments regardless of its retry day. A link is also due once its
  instrument gains an ISIN or FIGI it did not have (see "Identity").
- **A usable link is kept when the re-check could not settle it** (`publication: "kept"`). The
  stored listing stays, and only the retry day and the revision move, when: no candidate was
  accepted and the comparison was incomplete; no candidate was accepted and the stored listing
  was not itself rejected (only a failed price check or a listing the provider no longer has
  rejects it); or the accepted candidate differs from the stored one, the comparison was
  incomplete, and the stored listing was not rejected (the winner may have won only because
  another candidate, the stored one included, could not be compared). The retry day is the next
  day when the comparison was incomplete. The report's row for a kept link shows the kept link
  (its status, method, listing, the listing's currency, and this run's check of that listing when
  it was tried); a different listing accepted but not published is reported apart
  (`LinkResolutionResult.evaluated`), and the CLI lists it below the table.
- **Links written before revisions existed are re-checked once.** An automatic link at revision 0
  whose instrument's ISIN or FIGI is known only as a canonical alias (so its resolution could not
  have used it) is due once (`dueForResolution` in `resolution.ts`, the rule both
  `resolveInstrumentLinks` and `pendingInstruments` use; `linkIsDue` is unchanged). The re-check
  bumps the revision whatever it finds, and keeps a usable link unless a candidate replaces it, so
  a working link is never dropped.
- **A link is published only over the decision that was read.** Every write to a link increments
  `InstrumentMarketLink.revision` (resolution, the kept path, a manual link, and
  `markMarketLinkDue`). The facts carry the revision they were read at
  (`InstrumentFacts.linkRevision`, null when there was no link), and resolution reads the links
  before its provider requests, which can take a while. In the transaction that writes the outcome
  it takes its locks in one order, the order every link writer uses (`lockInstrumentForLink`, then
  `lockLink`, then the listing row `FOR UPDATE`; the manual link in `links.ts` and
  `markMarketLinkDue` do the same), and publishes only when the revision is the one read (or no
  link exists when none was read), the catalogue's ISIN and FIGI for the instrument (column or
  canonical alias) are those the resolution used, and, for a candidate read in the currency the
  listing recorded, the listing's currency fields (`quoteCurrency`, `providerCurrencyRaw`,
  `currencyInferred`) are still those the check read (`sameListingCurrency` in `store.ts`). Otherwise nothing is
  published for that instrument (`written: false`, `publication: "skipped"`). Either way the
  user's need is recorded, and needs are only ever lowered (`lowerInstrumentNeed` in `needs.ts`),
  so an import that lowered one meanwhile keeps its year. A manual link lowers the need the same
  way. A manual link (`setManualMarketLink`) publishes only over the revision it read before its
  provider request, and, when the chart stated no currency, only while the listing's currency
  fields are those its check read (the listing row is created if missing and locked `FOR UPDATE`
  after the link); otherwise it is refused with 409 and nothing is written, so a decision or a
  provider's currency recorded meanwhile stays, and the admin runs it again. Its stated currency
  must be a three-letter code (`isCurrencyCode` after `normalizeQuoteCurrency`; `GBp` reads as
  `GBX`), checked before any request, so the CLI and the route share the check. The report counts
  `published`, `kept`, and `publicationSkipped` beside the statuses; the
  refresh's `linksResolved` and `linksUnresolved` count only written outcomes, and the CLI shows a
  WRITTEN column and lists the outcomes it did not publish.
- **Market facts carry the catalogue's identifiers.** `loadUserInstrumentFacts` adds to each
  instrument the canonical ISIN and FIGI aliases the shared catalogue holds when its column is
  empty (`withCanonicalIdentifiers`): an ISIN learned after the instrument was created is an
  alias, and resolution searches by it. An alias that disagrees with the column is ignored, and
  aliases that disagree with each other give none. The facts record which identifiers came from
  aliases (`identifiersFromAliases`) and the link's revision, read with the identifiers in
  `src/lib/ledger/instrument-facts.ts`.
- **Resolution runs in a user's request with that user's trades.** `resolveInstrumentLinks`
  takes the requesting user's instrument facts as an argument (`src/lib/market-data/facts.ts`,
  built through the ledger loader); no market-data code reads `Transaction` or any other
  private table. The cross-check therefore uses only that user's trades. An admin's manual link
  is cross-checked against the admin's own trades in the instrument, or, with none, fetched from
  the link's recorded need and stored unverified.
- **A link stores the outcome, not the figures.** The shared row keeps status, method, listing,
  provider hints, `priceCheckPassed`, and candidate details that are fixed text or what the
  provider said (`sharedCandidateRecord`); anchor counts, ratios, deviations, ledger dates, and
  trade currencies go back in the request's response (the resolution report, the manual link
  result) only. The cross-check's FX request starts at the instrument's need less the 30-day
  lead. Link times are days (`checkedAt`, `nextAttemptAt` rounded up), and links and instruments
  have no update time; the valuation fingerprint digests each link's instrument, status, and
  listing instead.
- **Every user is checked against their own trades.** `loadValuationInputs` runs the
  cross-check for each market link against the valued user's priced BUY and SELL rows and the
  listing's stored closes (no session range, so it is never more lenient than resolution). A
  failure makes the link `PRICE_CHECK_FAILED` for that user only (`userPriceCheck: "FAILED"`):
  the position is valued from ledger prices with a `PRICE_CHECK_FAILED` issue whose reason is
  `USER_PRICE_CHECK_FAILED`. A user with no trade price the listing can be compared with (no
  priced trade, or none on a day with a close) is valued from the link, with an information-level
  `PRICE_NOT_CHECKED` issue (`userPriceCheck: "NOT_CHECKED"`). The cross-check reads each trade's
  price as quoted (`LoadedTransaction.priceQuote`): a Trading 212 share priced in another currency
  than its cash is checked in its own currency. Engine version 5.
- **Shared needs** (`src/lib/market-data/needs.ts`). Each market link records `neededFrom`: 1
  January of the earliest trade year any user imported for the instrument. An instrument's need is
  also kept in `InstrumentMarketNeed`, which an import writes whether or not a link exists, so a
  need recorded while another user's resolution is still fetching is not lost when that
  resolution creates the link from its own, later year. Planning, resolution, and manual links
  take the earlier of the two (`instrumentNeeds`); which links are due (`linkIsDue`) does not read
  it. `FxCurrencyNeed` records each currency some ledger moves cash in (transaction, account, and
  base currencies) with the same granularity. An import commit lowers all three, in its
  serializable transaction, for the rows it inserted; resolution sets a new link's need from the
  importing user's first trade year. Needs are never raised (a rollback leaves them). They are
  shared and plaintext and carry no user id; the privacy model lists the year as a residual leak.
- **Planning.** A refresh fetches each listing with a usable link, and each listing a user chose
  or confirmed (`ListingNeed`, see "Listing Choices"), from 30 days before the earliest of its
  links' `neededFrom` and its `ListingNeed`, and benchmarks and FX from 30 days before the earliest
  need of any link or currency. Listings go benchmarks first, then stalest first. Resolution fetches a
  candidate over the same range, so an accepted listing's history already covers its plan.
  FX (`refreshFx`, planned by `planFx` in `fx.ts`) fetches that whole range when a needed currency
  is unfilled: it has no stored rates, or its stored rates begin more than a week after the range
  starts (resolution's cross-check stores only the range it compares, and an import can lower a
  need after rates exist) and no complete full fetch from that start had rates for it. Otherwise
  it fetches from the oldest of the currencies' newest stored days less five (today less five when
  nothing is stored). Coverage is read per currency from what each answer contained, never from
  what was asked for: a fetch's report records its range, the quotes asked for, those its answer
  had rates for (`covered`), those it omitted (`missingQuotes`), its count of malformed entries,
  and the run's clock (`checkedAt`). A complete full answer that had rates for a currency covers
  it from that start: the provider began publishing it later, and re-asking on every run would
  refetch the whole history each time. An answer with malformed entries (the Frankfurter parser
  counts each entry that is not a positive rate of a requested currency on a date, or is a rate
  its `numeric(24,10)` column cannot hold exactly: `fitsMarketNumeric` in `numeric.ts`) is incomplete:
  it covers nothing, and fail-closed, each currency a malformed entry may belong to
  (`malformedQuotes`: its own currency, or every requested one for an entry that names none of
  them) stores none of that answer's rates (`wellFormedFxRates`), so its range stays unfilled and
  is asked for again on the next run, and preparation does not report the rates complete
  (`fxFillPending`). Such a currency is neither covered nor omitted. Rates of the answer's other
  currencies are stored. A currency a
  complete full answer omitted is not asked for the full range again until
  `FX_OMITTED_RECHECK_DAYS` (seven) have passed, a bounded recheck; incremental requests keep
  asking for it, so an answer that starts to carry it shows up. A need earlier than any full fetch
  covered is a new gap and is filled once.
- **Closes are stored un-adjusted.** Yahoo's closes are split-adjusted; each fetch converts
  them back with the split events in the same response
  (`raw = adjusted × Π ratio of splits after that date`), so a stored close is the price that
  actually traded and never needs rewriting. The ledger holds pre-split quantities plus
  explicit `SPLIT` rows, so quantity times stored close is right on every date.
- Quote currency comes from the provider response (`GBp` is stored as `GBX`), not from
  `Instrument.currency`, and never from a user's trades. When a chart omits it, the candidate is
  read in the currency the listing already records from a provider (`currencyInferred` false),
  because every holder's valuation reads the listing's closes in that unit. A candidate with no
  provider currency on a listing that records none is not accepted (`no_currency`: the provider
  stated no quote currency, and the listing records none a provider stated); an admin can link it
  by stating its currency (`scripts/market-data.ts link --currency`, `currency` in the route's
  body), which is stored as an admin's statement (no provider text and `currencyInferred` false;
  `listingCurrencyOrigin` in `store.ts` tells the three apart) and refused when the provider
  states another. Storage (`writeListingFetch`) changes the currency fields only with a provider's
  answer or an admin's statement: a refresh whose answer has no currency leaves them as they are.
  No current code writes `currencyInferred` true: it marks a currency an earlier build inferred
  from one user's trades, which every refresh run clears before anything else
  (`clearTradeInferredCurrency`, `refreshMarketData`; the closes stay and `lastChangedAt` moves),
  so valuation reads no closes in it (`LISTING_HAS_NO_CURRENCY`) until a provider or an admin
  states one. Resolution never relies on such a currency (`candidateCurrency`). A resolution that read a candidate in the listing's recorded
  currency does not publish if that currency changed before its transaction (see publication
  above).
- **One shared link per instrument, as the default; a user's own choice overrides it for that
  user.** The first resolving user's trades choose among listings that pass, and that listing is
  every holder's default: another holder who trades the same security on another venue is valued
  from it unless they choose their own (their own cross-check still runs, and a failure values
  their position from ledger prices). The link reveals nothing beyond that choice (see the privacy
  model's "Pass or fail"). A holder for whom the default is wrong chooses a listing, or no market
  price, on the review page ("Listing Choices"); the choice is a sealed row of their own and never
  writes the shared link. The operator's remedy for everyone is still a manual link.
- **The fetch audit's keys name no user's figures.** OpenFIGI's audit row has the fixed key
  `openfigi mapping`, not a count of the identifiers asked about (its stored request body still
  lists them, which is what was sent).
- **A session's bar is stored only once the session is established as finished**
  (`interpretChartResult`, for every caller), decided by the bar's own instant, never by its date
  alone (a session can start on one local date and end on the next). With a trading period in the
  answer (`currentTradingPeriod.regular`), until `SESSION_SETTLE_MS` (20 minutes) after its end
  only a bar whose instant is before the period's start is kept (a period without a start is
  taken to begin a day before its end). Without one, only a bar whose date is before the
  exchange's local date 20 minutes ago (`firstUnsettledDate`) and whose instant is at least a day
  and 20 minutes old (`MAX_SESSION_MS`), so such an answer can hold a close back up to a day;
  with no usable exchange zone either, the bars are dated in UTC and the date is taken in UTC−12
  (`LATEST_ZONE`), where a day ends last.
- **Publication over a version.** Every writer of a listing's closes reads the listing's version
  before its provider request (`readListingVersion`: `lastChangedAt`, or no row) and publishes
  only if it is unchanged under the listing's row lock (`lockForPublication`; the top-up's own
  lock compares it too); otherwise another writer published since the request started, the
  answer is discarded (`superseded`) and the listing stays due. The lock is `FOR NO KEY UPDATE`,
  taken before the transaction inserts anything that references the listing (its audit row's
  foreign key holds `KEY SHARE`, and two writers upgrading from it would deadlock). A superseded
  answer's audit row stays (`OK`) but is recorded as not full-history, with `superseded: true`
  in its report, so `lastFullFetchFrom` never counts it as coverage and a backfill that lost
  publication stays pending. `markListingChanged` stamps each
  change with the database's time of the write, at least a millisecond after the stored value, so
  `lastChangedAt` never goes back. The writers: `fetchListing` (full and incremental: the cron,
  prepare, the top-up's fallback), the top-up's append, and `storeAcceptedListing`
  (resolution, a manual link, a listing check or choice).
- The provider publishes a session's daily close some hours late (it arrives as null). Once
  the session has ended and settled, the parser takes that close from the quote's
  regular-market price, which is what the provider later publishes. A later refresh
  re-reads the last ten days and refetches the listing if a stored close moved by more than
  0.5%.
- Every provider response is retained gzipped in `MarketDataFetch`: 90 days of all
  responses plus the newest full history per listing indefinitely, so prices can be
  re-derived and history survives a delisting.
- The cron route refreshes and prunes on whatever schedule the platform gives it; newly seen
  instruments are resolved in the user's own requests: the import form's prepare loop, and the
  page-open preparation of a later analytics or Instrument prices visit (the command-line import still backfills
  in-request; see "Inline Jobs And The Cron Route"). Requests are serial with a minimum gap, bounded retries, and back-off on HTTP 429
  (short for request-scoped callers, long for the CLI).
- `scripts/market-data.ts` is the operations CLI: `status`, `resolve [--dry-run | --suggest]`
  (`--suggest` with `--dry-run` is refused: a model request writes its audit row and the shared
  cache), `refresh [--full]`, `link`, `no-market-data`, `prune`.

### Price Top-Up on Open

WP30 (`src/lib/market-data/top-up.ts`, `docs/PLAN.md` "WP30"). Opening an analytics page brings
the closes of the listings the user's valuation uses up to the newest finished session without
waiting for the next cron, cheaply enough to do on every open.

- **Scope.** The usable shared links (`RESOLVED`, `RESOLVED_UNVERIFIED`, `MANUAL`) of the
  instruments in the user's ledger, the stored listings of the user's own listing choices, and
  every benchmark (`openRefreshScope`). The instrument ids come from the transactions' blind
  index (`loadLedgerInstrumentIds`: one decrypt per instrument, each checked against its index).
  From there on everything read or written is shared reference data.
- **One request per twenty listings.** Yahoo's `/v7/finance/spark?symbols=A,B&range=5d&interval=1d`
  (`fetchRecentSessions` in `providers/yahoo.ts`) answers each symbol's last five daily sessions
  with the chart's metadata (currency, exchange time zone, the current regular session).
  More than 20 symbols is refused by the provider (400), so the adapter refuses to send more
  (`SPARK_MAX_SYMBOLS`); a symbol it does not know is left out of the answer, and "Not Found"
  (none known) is read as every symbol missing. Each entry is read by the chart's own rules
  (`interpretChartResult`): exchange-zone dates, cleaned closes, and no bar for a session until it
  is established as finished (above). Same headers, no redirect, a 1 MiB cap.
- **Append only.** A listing's answer is accepted only to add closes after its newest stored one
  (`historyTo`), checked by `decideTopUp`; a stored close is never rewritten. Every case it
  cannot establish goes to the cron's full per-listing fetch for that listing
  (`fetchListingsNow`, which handles splits, revised history, and currency), in this order: not
  in the answer (or not ticker-shaped, or the whole request failed); no regular session end
  named; a currency or exchange time zone other than the stored one; no bar on `historyTo`; an
  overlapping day not stored; an overlapping close not exactly equal to the stored close (a split
  after it, a revision, another precision); a session after `historyTo` with no close other than
  the open one (a close too large for its column counts as none, "Provider numbers" below); a bar
  dated after the named session, or the open session's; a close 1.2 times
  the one before it or more, or that much less (`SUSPECT_MOVE_RATIO`: an unadjusted split or a
  pence slip). With no split possible after an exactly matching overlap, the new closes are as
  traded. The appended rows name the request's fetch audit row (`MarketDataFetch`, request key
  `spark A,B,…`, report `purpose: "recent-sessions"` with each symbol's outcome), and the listing's
  `historyTo` and `lastChangedAt` move, so valuations that use it go stale. A listing whose
  version, `historyTo`, currency, or zone moved since it was read is left alone (`superseded`):
  another writer published meanwhile. `lastFetchedAt` is
  left to the full fetch, so the cron still refetches the listing next morning.
- **The gap and the skip.** `MarketSymbol.lastTopUpAt` holds the shared minimum gap
  (`TOP_UP_MIN_GAP_MS`, one hour, the one constant every caller reads). A listing is claimed by
  one conditional update just before its request, and only when neither a top-up nor any fetch
  (the cron's, a prepare step's) touched it within the gap, so two tabs or two users holding it
  make one request. The claim never waits for a row lock (`FOR UPDATE SKIP LOCKED`): a listing
  another writer holds is being written now, and a wait would start the request after the
  budget; the budget is checked again after each claim. A listing that already holds today's close in its exchange's zone, or the
  last weekday's at a weekend (except types that trade daily, `CRYPTOCURRENCY`), is not claimed
  (`noSessionSince`); nor is one disabled, backing off, or without history (a backfill is
  prepare's). Claims whose request did not start (a spent budget, a 429) are released; the
  listings of a refused request keep theirs for the hour.
- **FX.** After the listings, `refreshFx` runs when no successful FX request was checked within
  the gap (`fxDue`).
- **Quotes.** Each answer's latest traded price per listing comes back typed (`ProviderQuote`:
  the literal `regularMarketPrice` text, `priceHint`, the shape-checked currency, the quote time,
  the session end, the exchange zone), with the answer's fetch audit id and time
  (`TopUpReport.quotes`), and is stored as the listing's quote (WP31, below).
- **Triggers (WP31).** `POST /api/market-data/refresh` takes `{ "trigger": "open" | "manual" }`
  (no body is `open`; any other body is 400, a body that is not JSON 415). With a trigger the
  listings' gap is the trigger's (`live-gaps.ts`: `LIVE_OPEN_GAP_MS` 5 minutes on page open,
  `LIVE_MANUAL_GAP_MS` 1 minute on a press of Refresh) instead of the hour; a call inside it
  makes no provider request and answers `NOTHING_NEW`. The same requests ask for the euro pair
  of every needed currency (below). Requests are laid out by `layoutRequests`: each is formed
  around what can be claimed (pairs with a stored row, then listings), in order and as full as it
  can be while every later request keeps one (WP30's chunks of twenty when nothing else rides),
  and its spare places take the pairs with no row yet, adding requests up to one per claimable
  slot; a request of row-less pairs alone is never formed, and what still does not fit waits for a
  later refresh. Which of them wait turns from one refresh to the next: the layout takes the
  refresh's start in units of the gap as an offset and starts the row-less pairs it places from that
  offset times the spare places (wrapping round), so successive refreshes ask successive runs of
  them and none waits for ever behind the first ones in sorted order; with no row-less pairs, or
  room for all of them, the offset changes nothing. The per-listing fallback keeps WP30's pace (a listing fetched
  in full within the hour waits, `fallbacksDeferred`), and FX keeps its hour. The answer
  (`MarketRefreshAnswer`) is `{ status, closesStored, quotesChanged, ratesChanged,
  listingsUpdated, instrumentsPending, valuationStale }` with `status` one of `UPDATED`,
  `NOTHING_NEW`, `RATE_LIMITED`, `FAILED`, `DISABLED` (`refreshStatus`); the route logs counts
  only, each drop reason as its own count.

### Live Quotes and Rates

WP31 (`docs/PLAN.md` "WP31"). Today's figures move with the market between closes: a listing's
latest regular-session trade and each needed currency's live rate against the euro are stored as
shared reference data in their own tables, and the valuation uses them on its valuation date
only. **A quote is never a close and a live rate never a daily rate**: neither is written to
`MarketPrice` or `FxRate`, nothing that judges a listing (the cross-check, resolution, the
listing review) reads them, and every earlier day is valued exactly as without them.

- **Quotes** (`MarketQuote`, `src/lib/market-data/quotes.ts`): one row per listing, the newest
  trade (`storeQuotes` locks the stored rows, upserts, and never replaces a newer trade; it
  counts as changed only a row whose price, currency text, trade time, session date or end, or
  delayed flag moved, never a refetch). A provider quote becomes a row by `quoteRow`, in order:
  a positive, finite price cleaned as closes are (`BAD_PRICE`); a trade time that is a usable
  instant (`BAD_TIME`); a time zone, the answer's or the
  listing's (`NO_TIME_ZONE`); a named session end that is a usable instant (`NO_SESSION`); a trade in that session, at or
  after the period's start and less than a day and the settle time after it (`OTHER_SESSION`:
  before today's open the period is today's while the price is the previous session's); a trade
  no more than 5 minutes after the fetch (`FUTURE_TIME`). The period's start is the one the chart
  parser holds the session's bar back from (`regularPeriodStart` in `providers/yahoo.ts`: the
  stated start, else a day before the end; `ProviderQuote.sessionStart`), and the session is named
  by that start's exchange-local date, as the parser names `openSession`: a session that ends on
  the next local date keeps its own date, so its stored close later wins over its quote. It is
  `delayed` when fetched before its session's end and 10 minutes or more after its trade.
- **Provider times.** Every time the price provider states (a quote's trade time, the trading
  period's start and end, a bar's or a split's stamp) is read through `providerInstant`
  (`providers/yahoo.ts`): a finite number is not enough, since one past JavaScript's date range
  makes an invalid Date that passes every comparison and throws when stored, and one past year
  9999 formats as an extended year the database does not read. Years 1 to 9999 only. The parser
  gives no quote for an unusable trade time and no period for an unusable end (a start that is
  not usable counts as none), and `quoteRow` and `liveFxRow` check again (`BAD_TIME`,
  `NO_SESSION`), so one malformed entry is dropped by itself and the answer's other quotes,
  rates, and closes are stored.
- **Provider numbers.** Every number the market-data tables store (closes, split parts, daily
  rates, quotes, live rates) is `numeric(24,10)`: at most ten places and fourteen integer digits
  (`src/lib/market-data/numeric.ts`). One that does not fit is that entry's own malformed value,
  decided where the answer is parsed or its rows are built, before any transaction opens, so it
  never aborts the valid writes stored beside it: the chart parser reads a close (or a close
  filled from the quote) that is too large, once cleaned, as a missing one, and drops a split event
  whose part the column cannot hold exactly; `processDailyBars` leaves out a close that
  un-adjustment takes out of range (named as `unstorableCloses` in the fetch report); a quote or
  live rate out of range is `BAD_PRICE`; and a Frankfurter rate the column cannot hold exactly is a
  malformed entry, so its currency stores none of that answer's rates. In the top-up, a listing
  whose new close is too large falls back (`missing_close`) and its full fetch stores what fits.
- **Live rates** (`LiveFxRate`, `src/lib/market-data/live-fx.ts`): one row per currency, units
  of it per euro, from the pair `EUR<CCY>=X` (`fxPairSymbol`; never EUR or pence), asked beside
  the listings in the same multi-listing requests (`fetchRecentSessions` accepts pair symbols;
  each answer is keyed by the result's own symbol, never `meta.symbol`). Every refresh asks for
  every needed currency (`neededFxCurrencies`), never only the user's. `liveFxRow` drops an
  answer in another currency than the pair's (`WRONG_CURRENCY`; the pence pair states none), a
  bad price, an unusable trade time (`BAD_TIME`), no day's end, a trade off that London day, or a
  future trade; a dropped answer
  still moves the row's `fetchedAt`, which is the pair's claim (as `lastTopUpAt` is a
  listing's). A pair with no row yet is sent only beside a request that goes out anyway, so a
  pair the provider never answers is not asked on every call; the requests are formed around what
  can be claimed and such pairs fill their spare places (`layoutRequests`, "Price Top-Up on
  Open"), so with twenty or more needed currencies and no rows every pair still goes out, and
  when they do not all fit beside the requests, the ones left out turn from refresh to refresh.
- Both are stored in the transaction that records the answer, after its lock on the appended
  listings (`FOR NO KEY UPDATE`; a quote's row references its listing, and no insert that
  references a row is followed by a stronger lock on it), stamped with the run's clock. Unused
  pair claims are given back without waiting for a row lock. The cron writes neither.
- **The quote rule** (`decideQuote`, `src/lib/valuation/live-quote.ts`): a listing's quote
  prices an instrument on day D only when D is the valuation date, the listing has a stored close
  on or before D, the quote's session is after that close and on or before D, D minus the
  session is at most 5 days, its currency is the listing's (a quote without one only for a
  currency the provider stated), and, divided by any split after its session, it lies strictly
  within 0.7 to 1/0.7 of the last close carried to its session. Every fact it reads is in the
  fingerprint: the quote row, the listing's currency and its origin (a full fetch that only
  restates an admin's currency makes the provider's statement, which a currency-less quote
  needs, without moving `lastChangedAt`), the last close, and the splits. Otherwise the close is used; a
  quote set aside as out of the band raises `LIVE_DATA_SET_ASIDE` (info) for a held instrument.
- **The rate rule** (`decideLiveRate`, `src/lib/valuation/live-fx.ts`): a currency's live rate
  replaces its daily rate on day D only when D is the valuation date, it traded on D in the
  user's valuation time zone, a daily rate exists, it traded after that daily rate was fixed
  (14:15 Frankfurt time on its date, `ecbFixingInstant`), and it lies strictly within 0.9 to
  1/0.9 of the daily rate. A cross is live only when every leg that is not EUR passes; otherwise
  both legs are daily (`createFxResolver` with live options). Its inputs (the live-rate row, the
  daily rates, the time zone, the valuation date) are all in the fingerprint. A rate set aside as out of the
  band raises `LIVE_DATA_SET_ASIDE` for a currency a conversion needed. The fallback chain's
  anchors always use daily rates.
- **What the build records.** A position-day priced from a quote is `MARKET_LIVE`
  (market-priced, `isMarketPriced`), dated the quote's session. The summary (format 4) lists
  each instrument priced from a quote on the valuation date once (`liveQuotes`) and each currency
  whose live leg a conversion used, the base included (`liveFx`), each only when non-empty. The
  fingerprint's market-data version includes both tables (below), so a moved quote or rate makes
  the build stale; a refetch of the same values does not.
- **What pages read** (`src/lib/analytics/services/live.ts`): the stored build's lists, never the
  tables, so a page names exactly the inputs its figures used. `ResolvedQuery.live` (the scope's
  newest quote, with `sessionOpen` decided by the request clock and `delayed` when any is, and
  the live rates its open positions and cash were converted at), the trust strip's
  `coverage.live` on the valuation date, `HoldingRow.liveQuote`/`liveRate`, and the holding
  page's `lastPrice` marks and its own `live`; times are in the valuation time zone. A rate mark
  is base currency per unit of the currency. Request-time conversions on the valuation date use
  the build's live rates (`SimpleFx` with the `liveFx` overlay), so `loadCashRows` ties with the
  engine's cash. The holding page's price series ends with the `MARKET_LIVE` point. A
  benchmark's valuation-date point (`loadBaseCurrencySeries` with `live`,
  `BaseCurrencySeriesLive`) converts at the build's live rates (its `liveFx`, never a newer
  `LiveFxRate` row), so the benchmark and the portfolio convert at the same rates, and takes the
  listing's stored quote under the quote rule only when that quote traded no later than the build
  was stored (`builtAt`); otherwise its last close. The build stores no benchmark quote (the
  benchmark is chosen per request), so the quote is read at request time. The build's rates are
  already decided: they are applied on the valuation date as an overlay (`createFxResolver` with
  `sealed`; a cross is live when every leg that is not EUR is among them, as `SimpleFx` decides),
  never decided again against a daily rate stored after the build, which would set a morning
  build's rates aside for the benchmark alone. The point reports what it used
  (`BaseCurrencyPoint.live`: its quote, each live leg, and the listing currency it was converted
  from), and the benchmark service turns that alone, with no second read of the listing (a full
  fetch may restate its shared currency in between), into the benchmark's own mark by the same builders (`benchmarkLiveMark`, valuation time zone,
  `sessionOpen` by the request clock): `BenchmarkCoverage.live`, null when the point used nothing
  live, when the window does not end on the valuation date, or when the comparison is
  unavailable. A benchmark point can be live while the portfolio's figures are not (closes and
  cash in the base currency), so charts mark each series by its own inputs: `TimeSeriesChart`
  takes several provisional entries, each ringing its own series and adding its readout line only
  while one of them is drawn; the shadow chart and the growth chart's return mode ring the
  portfolio's lines by `query.live` and the benchmark's line by `BenchmarkCoverage.live`
  (`benchmarkLiveOfView`, `benchmarkProvisionalLabel` in `shared/live.ts`).

### Listing Choices

WP28 (`docs/PLAN.md`). The shared link is one of two sources of an instrument's listing; the other
is the user's own choice, which wins for that user.

- **The model.** `UserListingChoice` (sealed, one per user and instrument, found by the
  instrument's blind index; `src/lib/vault/repos/listing-choices.ts`) holds either a listing
  (provider and symbol) or "no market price", how the user came to it (`origin`: confirmed the
  current listing, a candidate, a lookup, a suggestion), the check's outcome when they chose it
  (`checkAtChoice`), and a revision. A new choice starts at a random revision from 1 to 2^30
  (`firstRevision`) and each save adds one, so a revision read before a choice was cleared and
  made again in another window does not match the new choice (a one in 2^30 collision is accepted:
  the revision guards a user's own windows against a lost update and is not a security boundary).
  It names its instrument by blind index, never by catalogue id, and survives a rollback and
  re-import of the rows. The valuation reads it through the ledger
  loader (`loadListingChoices`).
- **In the valuation.** `loadValuationInputs` reads the choices inside the build's
  `readLedgerSnapshot`, and `applyListingChoices` (`src/lib/valuation/listing-choices.ts`) replaces
  the shared link for that user only. A stored chosen listing is `MANUAL` with origin
  `USER_LISTING` and prices the position even when the user's trades disagree
  (`applyUserPriceChecks` marks `userPriceCheck: "FAILED"` and keeps the status; issue
  `PRICE_CHECK_FAILED` with reason `CHOSEN_LISTING_DISAGREES`, a warning). A chosen listing that is
  not stored, or is stored without closes or a currency, leaves the position on ledger prices
  (`UNRESOLVED_SYMBOL` with reason `CHOSEN_LISTING_MISSING`). `NO_MARKET_DATA` values it from trade
  prices (`UNRESOLVED_SYMBOL` with reason `CHOSEN_NO_MARKET_DATA`, information). A chosen listing
  no trade could check raises nothing. A choice of an instrument the ledger no longer holds is
  kept, ignored, and exported. The shared `InstrumentMarketLink` is never written by a choice.
  `loadInstruments` lays the choice over `market` with `market.source` `SHARED` or `YOUR_CHOICE`.
- **`ListingNeed`** (shared, no user id): the listing's symbol and 1 January of the earliest year
  some user's choice needs it from, lowered only (`lowerListingNeed` in
  `src/lib/market-data/listing-needs.ts`), never raised or removed. Planning refreshes a listing it
  names like one with a usable link, so a chosen listing keeps getting closes.
- **The review** (`src/lib/listings/review.ts`, `loadInstrumentReview`, `loadListingSummary`,
  `loadReviewRow`) builds one row per instrument the user has traded: the file's identity, the
  effective listing (the choice, else the usable shared link, labelled `YOUR_CHOICE`, `ADMIN`, or
  `AUTOMATIC`), this user's evidence for it from stored closes (`evidenceOf` in `evidence.ts`; no
  request), the link's other candidates, and a state (`reviewStateOf` in `review-state.ts`: the
  first of its rules that holds; `TO_REVIEW` asks for attention only while the position is held).
  Counts are of held instruments only. A row names its instrument by token, never by catalogue id.
- **Check** (`checkListing` in `choose.ts`, `POST /api/listings/check`) fetches one listing and
  answers this user's evidence; a listing that fetched with a provider's or an admin's currency has
  its closes stored (shared, as resolution's are). It writes no link, need, or choice.
- **A user's currency rule** (`evaluateForUser` in `choose.ts`, used by check, choose, and lookup).
  A chart that states a currency is read in it. A chart that states none is read in the currency a
  provider stated earlier for the stored listing (as resolution does) or, unlike automatic
  resolution, in the currency an admin stated for it (`adminCurrencyOf`, passed as
  `evaluateCandidate`'s `statedCurrency`), so a user can check and choose an admin-stated listing
  whether or not its closes must be fetched. The admin's currency counts only while the listing row
  the evaluation read still records it; otherwise the answer is no currency. A trade-inferred
  currency is never used. `resolveInstrumentLinks` does not use this rule.
- **Choose** (`chooseListing`, `PUT /api/listings/choice`). "No market price" writes only the
  user's row. A listing is fetched only when its stored history does not cover the user's need
  (from 30 days before the need's start to five days before today, with a provider's or an
  admin's currency); a listing with no data, no currency, or no closes for the days the user held
  it is refused (422 `NO_DATA`, `NO_CURRENCY`, `NO_BARS_IN_RANGE`). A listing the trades disagree
  with needs `acknowledgeMismatch` (else 422 `MISMATCH_NOT_ACKNOWLEDGED`, with the evidence), and
  the valuation then labels its prices. `CONFIRMED` names only the listing that prices the row now
  (else 400 `CONFIRM_NOT_CURRENT`). The write is one transaction under
  `LISTING_CHOICE_TRANSACTION_LIMITS`: the listing row is taken `FOR UPDATE` (created if new),
  its currency fields must still be those the check read (else 409 `LISTING_CURRENCY_CHANGED`),
  the fetched closes are stored, the `ListingNeed` is lowered, and the user's row is written
  against `expectedRevision` (else 409 `REVISION_CONFLICT`). The user cannot state a currency.
  `DELETE /api/listings/choice` clears the choice (`clearListingChoice`). Neither rebuilds the
  valuation: the answer says `valuationStale` and the page offers Update now.
- **Lookup** (`lookupListings` in `lookup.ts`, `POST /api/listings/lookup`): an ISIN goes to the
  search and OpenFIGI and its listings are ordered as resolution orders them (`candidateSymbols`);
  a ticker gives itself and its exchange-suffix rewrites; anything else is 400
  `NOT_A_TICKER_OR_ISIN` with no request. At most three are fetched (`LOOKUP_EVALUATED`) under the
  user's currency rule, their closes not stored; lookup writes only the fetch audit.
- **Lock order.** Choose takes only the listing row; it never locks an instrument or a link, so it
  cannot deadlock with resolution's instrument → link → listing order.
- **Routes and budgets.** `GET /api/listings/summary[?batch=<id>]` (counts over the ledger or one
  committed batch), and the three above. Each is signed in, reads a JSON body of at most 4 KiB,
  answers `ListingErrorBody` with a code on a refusal, and logs a 5xx once as `safeError`
  (`src/lib/listings/errors.ts`). Provider work runs under `LISTING_REQUEST_BUDGET_MS` (30 s) with
  the interactive HTTP policy; `maxDuration` is in `docs/DEPLOYMENT.md`.
  `POST /api/listings/suggest` (WP29) asks the suggestion source for one instrument. When the
  shared link is missing, `UNRESOLVED`, or `PRICE_CHECK_FAILED` it runs
  `resolveInstrumentLinks({ suggest })`, so a suggestion is published only through resolution's
  check; for a usable link it only checks each suggestion for the user (`checkListing`) and
  publishes nothing. It answers 503 `SUGGESTIONS_DISABLED` when suggestions are not configured, and
  runs under `LISTING_SUGGEST_BUDGET_MS` (45 s) with a 20 s reserve (`LISTING_SUGGEST_RESERVE_MS`):
  no provider request starts after 25 s, so the route's 240 s covers the last one, the FX request
  it may make, and the transactions that follow under a request's limits (195 s in all). A review
  row is `suggestible`, and the summary
  names up to five such instruments, while suggestions are on, the row wants a look for want of a
  listing or a failed check, the shared link is not usable, and the cache holds no fresh answer for
  its facts, or holds one whose listings the run had no time to fetch
  (`suggestionsLeftUnchecked`: a suggested listing that no stored candidate record of the link
  shows as checked; asking again costs no model request, since the answer is cached); the page
  and the import form then ask for them one at a time. The route's answer carries
  `valuationStale` (the user's valuation is no longer current), because resolution may publish an
  identifier provider's listing in a request whose `published` is false (that field speaks only
  of a model's listing); the page shows its Update now bar from it.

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

On the valuation date only, a listing's live quote takes the place of step 1's close while no
close of its session is stored (`MARKET_LIVE`, "Live Quotes and Rates" above); every earlier day
is priced exactly as without it.

Every position-day stores its price source, so pages can state what share of value came from
market data. Broker evidence is used here for price only, never for quantity.

Ledger `SPLIT` rows are cross-checked against provider split events for each holding period.
A provider split the ledger lacks is an error issue (`SPLIT_MISSING_IN_LEDGER`); the engine
never invents or rescales ledger rows, and the fix is a correction batch. A ledger split the
provider lacks is informational, because stored closes are already the raw tape.

FX uses ECB rates with EUR crosses, carried forward over non-publication days. When ECB has
no rate at all for a currency, the rate a broker recorded on its own converted trades is
used and flagged. On the valuation date a cross may use live rates instead, by the rule above.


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
| `summary` | format (4), date range, stats (counts, coverage by source, split check, issue counts, latest day, recorded and applied transfer links), the issues in the engine's order, the applied transfers between the user's accounts, the transfer summary (links not applied and why, the suggested pairs, at most 500, and the count to review), and the live quotes and rates the build used on its valuation date (`liveQuotes`, `liveFx`, each only when non-empty) | whole, when a page shows issues, transfers, or live marks |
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
taken over. It reads the fingerprint again and every input (the user's ledger, accounts,
evidence, and transfer decisions through the ledger loader, and the shared reference data) from
one state of the database: a read-only `REPEATABLE READ` transaction (`readLedgerSnapshot` in
`src/lib/ledger/loader.ts`). So the fingerprint it stores names exactly the rows, settings, and
decisions its figures come from: an import committed and rolled back while it runs (its empty
account deleted too, so every count and newest timestamp is as it was) is in neither, and a
settings change, even one changed back, never leaves one currency's figures under another's
metadata. The fingerprint's read gives the settings (base currency and time zone) and so the
valuation date; the engine computes under exactly those and the build stores them as its
metadata. Computing and encoding happen outside any transaction, and the new build is stored
and the lease released in one statement that checks the lease is still held, so readers see
the old build or the new one, never a mixture. A failure releases the lease, records the time,
keeps the previous build, and rethrows.

**The fingerprint** (`src/lib/valuation/fingerprint.ts`) is a SHA-256 over cheap aggregates
that stay plaintext under encryption: the engine version, the valuation date, the user's base
currency and time zone, count and newest `updatedAt` of the user's transactions and accounts,
count and newest `createdAt` of the user's broker snapshot sets (from the ledger loader), and a
global market-data version (count and a digest of every market link's instrument, status, and
listing; for every listing its
quote currency and that currency's origin as `listingCurrencyOrigin` reads it (provider, admin, or
trade-inferred), `lastChangedAt`, newest close date, and split count; newest `fetchedAt` and
count of FX rows; and, since WP31, a count and digest of every quote's listing, price, currency
text, trade time, session, and delayed flag and of every live rate's currency, rate, trade time,
and day's end, never their fetch times). The stored build keeps it only as a keyed hash (above), so comparing needs
the user's index key. It changes wherever the previous per-row fingerprint did, and also when
market data the user does not hold changes, so a valuation can be reported stale without a
figure moving.
It also reads the user's listing choices (their count and a digest of each row's id and revision,
`listingChoiceAggregates`), so saving, changing, or clearing a choice makes the stored build
stale. Engine version 12 (WP31: live quotes and rates on the valuation date).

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
- **TWR.** Daily chain-linking, with a day's net external flow timed by its sign: money in is
  there from the start of the day, `r = V / (V_prev + flow) − 1`; money out leaves at the end
  of the day, `r = (V − flow) / V_prev − 1`, so what was withdrawn was at risk for the day it
  left (taking it out at the start would read emptying an account a fraction below the
  previous close as −100%). A day whose base (`V_prev + flow` in, `V_prev` out) is not
  positive has no return and the chain treats it as 0. `dayFactor` in `math/twr.ts` is the
  one place a daily return is formed; the scope TWR, its wealth index, drawdown, and the demo
  fixtures all chain through it. Annualised only for windows of 365 days or more.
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

### Transfers Between The User's Own Accounts

Moving money from one of the user's accounts to another is a `WITHDRAWAL` in one and a
`DEPOSIT` in the other. Counted as both, it inflates money in and money out wherever the two
accounts are shown together. The ledger rows are never changed; the user links the pair, and the
analytics leave a linked pair out of money in and out when both accounts are in scope.

**Detection** (`src/lib/ledger/transfer-links.ts`, pure). Two rows are compared by the cash each
moved as its account settles it (`settledCash` with the row's account, as the ledger stepper and
the valuation count it: `CashRow.settled`), not by the amount and currency the row states, since a
row carrying a broker's rate can settle in its account's currency. A suggested pair is a
withdrawal and a deposit that settled the same amount in the same currency in two different
accounts, the deposit dated
from the withdrawal's day to `TRANSFER_SUGGESTION_MAX_DAYS` (4) days after it, in the user's
time zone. Every candidate is counted; when a row has several, each is shown with how many others
share a row, and one is marked preferred by a one-to-one matching (withdrawals oldest first,
each taking the oldest free deposit), so equal amounts sent in a row pair up in order. The count
to review is the number of preferred pairs. Rows that are an end of a recorded link are not
suggested, and neither is a pair the user dismissed (either of its rows may pair with another).
`findTransferPairs` indexes deposits by settled currency, amount, and day, so each withdrawal finds
its candidates by lookup; it counts the candidates by binary search without building them, keeps
at most `limit` of them (`TRANSFER_SUGGESTION_LIMIT`, 500, by default), and can keep only the
preferred ones. The matching finds each withdrawal's deposit in a segment tree of the free
deposits that skips taken ones and those in the withdrawal's own account together
(`FreeDeposits`), and listing skips each run of same-account deposits at once, so no step rescans
an account's deposits per withdrawal. Unit tests hold 3,000 withdrawals and 3,000 deposits of one
amount (nine million candidates) to under five seconds, and 30,000 withdrawals from an account
beside 30,000 deposits into it to under ten (a walk of the window took about a minute); a randomised test compares every result with the
quadratic definition, and a fixed case does so (and is worked by hand) where several withdrawals
compete for the same deposits, one pair is dismissed, and deposits fall on both edges of the
window and just outside them.

**Decisions** (`TransferDecision`, `src/lib/vault/repos/transfer-decisions.ts`). A `LINK` says the
two rows are one movement; a `DISMISSAL` says a suggested pair is not one. A row is named by its
account id and dedupe key, never by its row id: a rollback deletes the row and a re-import makes
a new row with a new id and the same name, so a decision survives rebuilds, rollbacks, and
re-imports. The database enforces:

- a row is an end of at most one link, in either role: each link holds one `TransferLinkEnd` row
  per end, keyed by the user and the end's blind index (`transfer-end` domain), so a row cannot
  be the withdrawal of one link and the deposit of another (an import identity rolled back and
  re-imported with the other sign); the per-role unique indexes `outEndIndex` and `inEndIndex`
  stay;
- a pair is dismissed once (a unique `pairIndex`); a check constraint ties the indexes to the
  kind.

The end rows are not trusted to be whole: the migration that added them backfilled them once,
but it ran before the code that writes them went live, so the release it replaced could still
record a link without them, and where two existing links shared a row only one could hold it.
So every writer first brings them up to date inside its transaction, after its locks and its
unlinks and before its inserts (`ensureTransferLinkEnds`, one statement over plaintext indexes):
every row a link names is reserved for the oldest link naming it, in either role. A
link stored without end rows gets them; where two stored links share a row the older holds it,
exactly as the review treats them (the newer is not applied, `ROW_IN_ANOTHER_LINK`, until one is
unlinked); and when the link holding a row is unlinked the next oldest link naming it takes it.
A pair that holds both a link and a dismissal (stored before one decision per pair was kept) is
reported on the link and not applied (`LINK_AND_DISMISSAL`); unlinking it leaves the dismissal,
and unlinking and approving it in one request leaves the link.

**Upgrading a self-hosted copy across the end rows.** A copy that ran a build which recorded links
without end rows (the release before the end rows existed, or one that was still serving while
the migration that added them ran) can hold links that share a row, or links whose rows are not
reserved. Nothing has to be done by hand, and no database trigger guards it: the first decision
recorded after upgrading (any approval, dismissal, or unlink, on the page or with
`scripts/transfer-links.ts`) reserves every link's rows, the oldest link naming a row holding it,
and the valuation already ignores the newer of two links that share a row (`ROW_IN_ANOTHER_LINK`).
So after upgrading, record any decision once, then review the links the Reconciliation page shows
as not applied and unlink the ones that are wrong. This project's own deployment never ran a
release that recorded links without end rows.

`recordTransferDecisions` takes row ids only. It reads each row for the user, takes the user's
decision lock (`lockUserTransferDecisions`: a transaction-scoped advisory lock keyed by the user),
locks the rows' accounts (`lockTransferAccounts`: `FOR NO KEY UPDATE`, in id order), reads the
rows again, checks each pair (`transferPairProblem`, on the settled legs), and records the
request's unlinks, links, and dismissals in one transaction, all or none. A refused pair is 409;
another user's row, or an account deleted while the request ran, is 404. The user's lock is taken
on every request, an unlink-only one included, and by `deleteAccountIfEmpty` before its account
lock: the unlinks, the end-row repair, and an account's cleanup each rewrite end rows across all
the user's links, so without it two unlinks could each wait on the end rows the other had just
deleted. One user's decision writers therefore run one after another, never in a deadlock. The
account lock conflicts with deleting the account, so a decision is never recorded for an account
being deleted. There
is one decision per pair: approving a dismissed pair replaces the dismissal (counted as
`undismissed`), which is how a dismissal is undone; dismissing a linked pair is refused (unlink
it first). Deleting an account deletes the decisions that name it (its id is sealed, so they are
found by decrypting); deleting the user cascades.

**At every build** (`loadValuationInputs`), the user's decisions are checked against the ledger
(`reviewTransfers`): a link applies only when both rows are present and still one movement;
otherwise it is ignored and its reason kept (a row rolled back, a row corrected to another type
or amount, a row in another link, a pair also dismissed, or rows that state the same money but
settled different cash, `SETTLEMENT_DIFFERS`: a conversion the transfer model cannot represent,
since the engine removes each leg's own settled cash and carries the out leg's in transit). The decisions are a fingerprint input (their count and a
digest of their ids, `transferDecisionDigest`), read in the same database snapshot as the
decisions the build applies (see "Building" under Valuation Snapshot), so the stored fingerprint
names exactly the decisions applied, whatever was recorded or deleted while the build ran.

The engine changes no account's figures. For each applied link it records each leg's day and its
value in base currency, the link's currency and amount, and, for money not in base currency whose
legs fall on different days, the money's value in base currency on each day it travels, at that
day's rate (`transit`). It also records, for comparison only, a digest of the two rows it applied
the link to (`legs`, `transferLegsDigest` in `src/lib/valuation/transfer-legs.ts`): each leg's
account, its own ledger day, and the exact currency and signed amount it settled. The figures are
rounded as the snapshot stores money (twelve places) and the leg days are the days the legs were
applied on (a row dated after the valuation day is applied on that day), so neither can be
compared with the ledger; the digest can. A leg the engine could not value leaves the link not
applied (`NOT_VALUED`). The snapshot summary stores the applied legs and the transfer summary: the
links not applied and why, the suggested pairs (at most 500), and the count to review. Format 2
of the snapshot carries them, and format 3 adds the digest to each applied transfer; a format 1
summary reads as having none, a format 2 transfer reads without its digest, and the engine
version (10) makes an older build stale so it is rebuilt rather than misread.

**In the analytics** (`applyOwnTransfers` in `src/lib/analytics/services/load.ts`), a link
applies when both of its accounts are in the scope, or both are in a group a breakdown combines
(`combineAccountSeries`):

- the out leg comes off gross withdrawals and the in leg off gross deposits, and net flow loses
  both, so the day's return (`dayFactor`) sees no flow for them;
- while the money is in transit it stays in value and cash once, at each day's rate
  (`transferInTransit`); when the broker dates the arrival first, the value that arrived comes off
  for the days until the money leaves;
- the change in the money's base-currency value from the day it leaves to the day it arrives is
  an FX effect, day by day; value, gain, and both returns equal holding the money once;
- flow markers and entry counts lose both legs.

Combined breakdowns (Overview's allocations, Diversification's account and cash breakdowns and
its history, Holdings' cash rows) show money in transit at the period's end as its own cash line,
"Moving between your accounts" (`IN_TRANSIT_BUCKET`, from `transitCashAt`), negative when the
broker dated the arrival first, so they add up to the summaries.

The amount moved is shown where net invested and gain are explained (Overview's summary strip,
Performance's contributions) in the user's base currency: the total of the movements with a leg
in the window, each counted once at the value of its arrival (or of its departure when only that
is in the window). The field is present only when positive.

**Where the user decides.** The Reconciliation page's "Transfers between your accounts" section
(`#transfers`) lists the suggestions (dates, the two accounts, the amount with every decimal
place the ledger holds, currency) with Approve and Not a transfer, several at once (at most 100,
one request, one rebuild); the recorded links with Unlink; and each link's status. The section
is computed fresh from the ledger and the decisions in the request
(`src/lib/ledger/transfer-section.ts`), and the stored build says which links its figures apply
(`readStoredTransfers`):

- **Applied**: its rows are still one movement and the stored build applied it to these very legs:
  the digest the build stored of both legs equals the digest of the rows now (the same accounts,
  ledger days, and exact settled cash of each leg). A build that applied the link to other money
  (a rollback and re-import that kept the rows' names and changed an amount, of either leg) does
  not make it applied, and neither does a build without the digest (engine version 9 or earlier,
  which may have checked only the outgoing leg): it shows as pending until a build includes the
  legs as they are.
- **Not applied**, with the reason: its rows are no longer one movement, or the build could not
  value it.
- **Recorded, valuation pending**: its rows match, but the stored build was made without it, or
  applied it to other legs.
- **Recorded; the valuation is unavailable**: there is no stored build, or it could not be read.

A link whose rows now settle different cash shows each leg's settled amount and currency, and,
where it differs, the amount the row states (both rows stating USD 640 while one settled GBP 512
reads "US$640.00 out" and "£512.00 in, stated as US$640.00", which is what `SETTLEMENT_DIFFERS`
explains); a row that is gone shows what it stated when the link was recorded. The host script's
listing shows the same. Links and suggestions
have separate limits (`linkLimit`, `suggestionLimit`), each 500 on the page
(`TRANSFER_SECTION_MAX_ROWS`); the counts stay exact.

`POST /api/transfers` records `{ approve, dismiss, unlink }` (at most 100 of each, a 64 KiB body)
and rebuilds through `rebuildAfterLedgerChange`. Its answer is counts, the rebuild's status, and
the count to review with the id of the build that counted it (`transfersToReviewAfter`); both are
null unless that rebuild built or kept the stored build, since after a busy or failed rebuild the
stored build predates the change. The import commit route answers the count the same way, only
when it is positive. The page says when a rebuild did not include the decision. The Overview
evidence strip and the import result after a commit show "N possible transfers between your
accounts to review", linking to the section; the count is read from the stored build and never
travels in a URL.

`scripts/transfer-links.ts` does the same from the host (checks only, unless `--commit`): `list`
prints every link with its status and lists no suggestion (their counts are still printed, from
the index); `suggest` prints the first 500 suggestions and the counts, and
with `--commit` links every preferred pair, a hundred per transaction
(`linkPreferredTransfers`), then rebuilds once; `unlink` finds the link by id for the user
(`getTransferLink`). A usage mistake, a failed unlock, or a refusal with a 4xx status prints its
fixed message; any other failure prints only its class, code, and location
(`operatorErrorText`, `src/lib/script-errors.ts`), never its message.

### Analytics Access

- Pages are server components: `/` (Overview), `/performance`, `/diversification`,
  `/holdings`, and `/holdings/[instrumentToken]`. They call the service functions in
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
  data: derived figures are cached on the request's own loaded rows (combined account series
  on an account's daily rows, position figures on a holding's period data), and
  `services/__tests__/no-module-cache.test.ts` refuses a module-level map or counter in the
  services. At about 50,000 position-days and 2,500 transactions each analytics page measured about
  100 to 450 ms of server time on the development host before encryption, and about 170 to 430
  ms with everything sealed and the ledger decrypted per request (WP5b, host load 2 to 3.7 on
  4 CPUs; `tests/integration/analytics-latency.test.ts`, docs/PLAN.md "5b outcome"). API
  routes exist only for mutations and polling:
  `/api/analytics/status`, `/api/analytics/recompute`, `/api/cron/market-data` (shared data
  only, bearer secret),
  `/api/analytics/classifications/[instrumentToken]`, `/api/analytics/settings`,
  `PATCH /api/accounts/[accountId]` (wrapper label only), and the ADMIN-only
  `/api/market-data/links` (`GET`, and `PUT` with the instrument in the body). Instruments and their market links are shared between
  users, so only an admin may change a link; classification overrides are per user.
- Shared UI primitives and the rules pages follow are documented in
  `src/components/analytics/README.md`.
