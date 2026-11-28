# WP8 security review, second pass, 2026-11-28

Reviewed at commit `2b97156` (branch `wp8-security-review-2`, a snapshot of `main`). The first
pass is `docs/reviews/2026-11-28-security-review.md`, done at `302e9c0`. This pass covers the
fixes for its thirteen findings (WP9), the statement upload (WP6), and the whole again.

Evidence labels, as in the first report:

- **Confirmed (run)**: I executed something that shows it (a throwaway probe, deleted afterwards).
- **Confirmed (read)**: I followed the code path end to end.
- **Suspected**: the code reads that way, but I did not execute the scenario.

What I ran: `npm ci`, `npm run prisma:generate`, `npm test` (106 files, 1,008 tests, all pass),
the Postgres integration suite against a throwaway database of my own (21 files, 311 tests, all
pass), three throwaway integration probes (row identity, the shared catalogue, a sign-in
that overlaps sign-out everywhere), and three throwaway unit probes (amount signs, the cost of a
hostile file, what the generic format accepts as an instrument). I did not run a production
build, a browser, or anything against a deployment; statements about Next.js internals are from
reading `node_modules/next` (16.2.6).

## Verdict

The system is ready for a first private deployment (sign-up closed, users the operator trusts),
once WP7's checklist is done on the preview deployment: the session redesign holds, all
thirteen earlier findings are closed (two with a remaining gap, two with their platform part
still open as ruled), and nothing I found lets anyone read another user's sealed data. It is not ready for public sign-up: a
signed-in user can stop the server with a 16 KiB upload (finding 1), can block other users'
imports and put arbitrary text in front of them through the shared instrument catalogue
(findings 2 and 3), and the platform rate limits are still to come. Separately from security,
two parser faults put wrong figures in a ledger without any self-check noticing (findings 4 and
5); fix them before the first real Trading 212 or generic CSV import, whoever the user is.

Nothing below blocks a private deployment.

## The thirteen earlier findings

| # | Finding | Status |
|---|---|---|
| 1 | Shared market link stored figures from one user's trades | Closed |
| 2 | Catalogue rows carried exact timestamps | Closed |
| 3 | A lost recovery code could not be replaced | Closed |
| 4 | Any user could decide how a shared instrument is named and priced | Closed with a remaining gap |
| 5 | Rate limits and a scrypt concurrency cap | Code part closed; platform limits open, as ruled |
| 6 | Log id fields accepted any short string | Closed |
| 7 | Console guard missed `dir` and `dirxml`; platform unverified | Code closed; the two platform checks open, as ruled |
| 8 | Debug window was a plaintext column | Closed |
| 9 | A session cookie held the data key for good | Closed with a remaining gap |
| 10 | Undetected changes by a database writer | Closed (three fixed, the rest documented) |
| 11 | Export triggerable from any site; no security headers | Closed |
| 12 | Catalogue instrument ids in URLs | Closed |
| 13 | Fast paths differed on crafted input | Closed |

1. **Closed.** Confirmed (read). The link write takes `sharedCandidateRecord`
   (`src/lib/market-data/resolution.ts:82-86`, `:665`), which replaces every detail with fixed
   text or the provider's own span; `priceCheck` is gone from the schema and only
   `priceCheckPassed` remains; the cross-check's FX request starts at the need less the 30-day
   lead. `tests/integration/market-data-at-rest.test.ts` dumps every shared table after a
   resolution with real bars and searches for trade dates, margins around them, ratios,
   deviations, and counts; reverting the fix puts the ratio and the ledger-activity dates back
   and fails it.
2. **Closed.** Confirmed (read). `Instrument` and `InstrumentMarketLink` have no `updatedAt`;
   `checkedAt`, `nextAttemptAt`, and every catalogue `createdAt` are `@db.Date`
   (`prisma/schema.prisma:183-217`, `:478-508`). No code path creates an `Institution`
   (`src/lib/ledger/institutions.ts`), and a broker-scoped alias is kept only for a catalogue
   slug (`src/lib/ledger/instruments.ts:79-83`). `MarketSymbol` and `MarketDataFetch` times stay
   exact and the privacy model says so.
3. **Closed.** Confirmed (read). `reissueRecoveryCode` (`src/lib/security/accounts.ts:264-293`)
   re-checks the password in the known-device lane and writes with an update conditional on the
   session epoch and the old recovery wrapping. I walked each pair of concurrent operations
   (two reissues; reissue and recovery; reissue and password change): one wins and the other
   answers 409, and no interleaving leaves a code that was shown but does not work. The code is
   returned once with `private, no-store`, logged nowhere, and held only in React state
   (`src/components/auth/RecoveryCodeNotice.tsx`). The type-back check is client-side only, which
   is right for its purpose. The test covers the lost-response case; it does not race two
   requests (see the guardrail table).
4. **Closed with a remaining gap.** Confirmed (read) for the fix, suspected for the gap.
   `applyUserPriceChecks` (`src/lib/valuation/inputs.ts:295-327`) runs the cross-check against
   the valued user's own trades and downgrades a failing link to ledger prices with an issue.
   Two things remain. First, a user with no priced trade in the instrument is "valued from the
   link as before" with no flag (`:290`), and the Trading 212 format records no price whenever
   the quoted price is not in the cash currency (`src/lib/import/formats/trading212.ts:189-193`),
   which is every foreign share in a sterling account. Second, identifier candidates are tried
   first, but each is still judged against the resolving user's trades
   (`resolution.ts:95-114`), so a file whose prices sit near another listing's closes makes the
   right candidates fail and the file's own symbol pass. Together: the first importer of an ISIN
   can still attach the wrong listing, and a later user without priced trades is valued from it
   as a market price. The first importer also still chooses the name every later user sees
   (new finding 3). Smallest fix: treat "no anchors for this user" on a link someone else
   resolved as unverified for that user (an estimate label, not an issue), and accept a
   file-supplied symbol for an instrument that has a strong identifier only when no identifier
   candidate was found at all.
5. **Code part closed; platform limits open, as ruled.** Confirmed (read). The gate
   (`src/lib/security/scrypt-gate.ts`) refuses before any throttle counter changes and answers a
   known and an unknown address alike; the health route answers 503 on failure; the preview
   route has its own bounded read. `docs/PLAN.md` WP7 lists the platform limits plainly. What
   the gate does and does not give is new finding 9.
6. **Closed.** Confirmed (read); unit tests pass. Id keys are an allow-list with UUID or cuid
   values, any other key ending in `Id` is refused at type level and at run time, and an error
   `code` passes only in known shapes (`src/lib/log.ts:153-196`, `:260-325`). Small residue: the
   SQLSTATE shape accepts any five characters that start with a digit, and a "value" field still
   accepts any short string at run time when a caller defeats the type with `any`.
7. **Code closed; the two platform checks open, as ruled.** Confirmed (read). The guard walks
   the console and its prototypes and replaces every function-valued property
   (`src/lib/log.ts:449-508`). The platform checks are on WP7's checklist with the exact steps.
8. **Closed.** Confirmed (read). `debugActive` (`src/lib/security/accounts.ts:377-383`) needs a
   tag that is the user's own keyed hash over the user id and the end, and an end at most 120
   minutes ahead; the test changes the column, the end, and the user and expects a closed window.
   Residue: a database writer who saved a `(debugUntil, debugTag)` pair can restore it after the
   user closes the window early, until its original end (at most 120 minutes after it was
   opened). No `log.debug` call exists in `src/` (grep).
9. **Closed with a remaining gap.** Confirmed (read) for the design, confirmed (run) for the
   gap. The cookie holds a session id and a random key; the row holds the data key wrapped under
   it, bound to the user id and its own purpose; sign-out, sign-out everywhere, password change,
   and recovery delete rows in the same transaction as the epoch bump. The test at
   `tests/integration/auth.test.ts:376` opens the cookie with `AUTH_SECRET` after sign-out and
   finds no row; it fails if the deletion is removed. The gap is new finding 6: a sign-in that
   overlaps one of those endings leaves a row behind. Data-key rotation is not built, and the
   privacy model says so in plain words.
10. **Closed.** Confirmed (read). The ledger is read `ORDER BY "tradeDate", id`
    (`src/lib/vault/repos/transactions.ts:320-325`); the sealed valuation meta carries the keyed
    fingerprint and `checkCopies` compares it, with a build lacking the copy never counted
    current (`src/lib/vault/repos/valuation-snapshots.ts:99-111`); sign-in and recovery compare
    the stored public key with the one the private key gives. The tamper tests are generated from
    the manifest. The rest is recorded in the privacy model's "Integrity".
11. **Closed.** Confirmed (read). The export answers only `Sec-Fetch-Site: same-origin`
    (`src/app/api/export/route.ts:14`), which a redirect chain through another site does not
    satisfy. The proxy sets a nonce policy on every page and a load-nothing policy on every API
    response; `next.config.mjs` sends the three static headers. See "Checked and found sound" for
    the policy itself.
12. **Closed.** Confirmed (read). Every path and query parameter that names an instrument takes
    the user's token (`src/lib/ledger/instrument-token.ts`); the admin route takes the id in the
    body; the logger refuses `instrumentId`. I found no remaining catalogue id in a path, a query
    string, a rendered link, or a log field. A different private value still reaches URLs: new
    finding 7.
13. **Closed.** Confirmed (read). `STORED_MONEY_PATTERN` gates both modes of the exact sum
    (`src/lib/valuation/snapshot.ts:343-358`) and `isPlainJson` refuses an own `__proto__` key
    (`src/lib/vault/repos/json.ts:41-45`).

## New findings

### 1. A small upload can exhaust memory and hold the server for a minute before any limit applies

Severity: **fix before public sign-up**. Confirmed (run).

Where: `src/lib/import/statements.ts:216-229` (the payload is stored, the whole file parsed, and
only then the row limit checked); `src/lib/import/formats/values.ts:13-26` (`readCsv`:
`csv-parse/sync` with `info: true`, then a second array); `src/lib/import/ibkr-statement.ts:184-208`.

The size limits bound bytes, not rows. Sixteen mebibytes of two-byte lines is 8.4 million
records, and it gzips to 16 KiB. Measured on this host with a 3 GB heap limit:

| File (16 MiB inflated) | Compressed | Result |
|---|---|---|
| `x` on every line, generic CSV header | 16 KiB | out of memory after 58 s, process killed |
| `,` on every line | 16 KiB | out of memory after 56 s, process killed |
| 700,000 valid deposit rows | 40 KiB | parsed in 7.6 s at 800 MB, then refused by the row limit |
| Interactive Brokers header, then short rows of an unknown section | 32 KiB | 44 s and 1.1 GB, then refused |

Parsing is synchronous, so for that minute the instance answers no other request, and an
out-of-memory kill takes every in-flight request with it. Each attempt also leaves its sealed
raw payload behind (finding 8). It needs a signed-in user and nothing else.

Why the tests miss it: the upload tests cover a 512 MiB decompression bomb (bytes) and a file
over the row limit of ordinary rows; none sends many short lines.

Smallest sound fix: count line breaks in the inflated text before storing or parsing, and refuse
above a cap a real statement cannot reach (for example ten times `MAX_STATEMENT_ROWS`), with the
same 413 message. Pass csv-parse a record limit (`to`) one above the cap as a second line of
defence, and drop `info: true` in favour of a line counter. Move the row-limit refusal before
`createRawPayload` where it can be known (the line count can).

### 2. One user's file can block every other user's import of a ticker, through the shared catalogue

Severity: **fix before public sign-up**. Confirmed (run).

Where: `src/lib/ledger/instruments.ts:50-68` (a bare symbol becomes the shared alias
`canonical:symbol:<SYMBOL>`), `:155-166` (a strong identifier with no match plus a weak alias
that matches another row is `CONTRADICTORY`), `:267-269` (the commit throws 409).

Instruments are shared and matched by aliases. The symbol alias has no exchange for Trading 212
and generic CSV files, so it is global. Probe: user A commits a generic CSV with symbol `ZZPROBE`
and one ISIN; user B previews a file with the same symbol and a different ISIN (preview: one new
row, no warning) and commits; the commit answers 409 "Instrument identifiers conflict: isin" and
imports nothing. B cannot import any file containing that ticker until an operator edits the
catalogue.

Three consequences. A signed-in user can upload a file pairing popular tickers with invented
ISINs and so stop everyone else's imports of them. Two honest users who hold different
securities with the same ticker (the same letters on two exchanges) collide the same way, and so
does one user who holds both. And the refusal tells B that someone already imported that ticker
with another identifier, which with few users is information about another user's holdings.

Why the tests miss it: `ledger-ingestion.test.ts` covers contradictions as a single user's
conflict to review; nothing imports the same symbol as two users.

Smallest sound fix: when a file carries a strong identifier the catalogue does not know, do not
treat a match on a bare symbol alias as a contradiction. Create a new instrument for the new
identifier (two instruments with one ticker are legitimate) and leave the symbol alias with the
row that already has it, so a symbol-only file still resolves to one row. Keep `CONTRADICTORY`
for a broker's own instrument id (a broker-scoped alias) that names a different strong
identifier. Longer term, key symbol aliases by exchange or currency.

### 3. Text from one user's file reaches the shared catalogue, other users' screens, and provider requests unchecked

Severity: **fix before public sign-up**. Confirmed (run) for what the format accepts; confirmed
(read) for where it goes.

Where: `src/lib/import/csv.ts:21-22` (`symbol` aliases include `instrument` and `epic`; `name`
aliases include `description`); `src/lib/import/formats/generic-csv.ts:122-126`, `:160-167`;
`src/lib/ledger/instruments.ts:284-296` (the first importer's text becomes the shared row);
`src/lib/market-data/resolution.ts:111`, `:117-121` (the symbol and ISIN become provider
requests); `src/lib/market-data/providers/yahoo.ts:239`.

No format checks the shape of a symbol, an ISIN, or a name. Probe: a generic CSV with the
columns `Instrument`, `ISIN`, and `Description` holding free text produced an instrument
identity whose symbol, ISIN, and name were those three strings; `candidateSymbols` then listed
the free text (and the same text with `.L` appended) as symbols to request, and `figiJobFor`
returned it as the ISIN to send to OpenFIGI.

So:

- A description column, which the privacy model lists as private, is stored as
  `Instrument.name` in a shared plaintext table when the row creates the catalogue entry, is
  returned to any `ADMIN` by `GET /api/market-data/links`, and is shown as the instrument's name
  to every later user whose file resolves to that row.
- Whatever sits in the symbol or ISIN column leaves the host in a request path or body and is
  stored in `MarketDataFetch.requestKey` and `url` and in the link's `candidates`. Rule 4 of the
  privacy model ("outbound requests carry tickers, FIGI or ISIN identifiers") is a description of
  well-formed files, not something the code enforces. The request host is fixed and the symbol is
  URL-encoded, so this is disclosure of file content, not request forgery.
- Any user decides the name others see for a shared instrument (the naming half of earlier
  finding 4). React escapes it and the Content-Security-Policy stops script, so the risk is
  misleading text, not code.

Why the tests miss it: the at-rest canary allows instrument canaries in the shared catalogue by
design, and its fixtures have a `Name` column; the manifest rule accepts `statement` as a source.

Smallest sound fix: validate at the format boundary and hold the row out otherwise: a symbol of
ticker shape (the existing `YAHOO_SYMBOL_PATTERN` is close), an ISIN of twelve characters with
its check digit, a name capped in length. Remove `description` from the name aliases. Prefer the
identifier provider's name for a catalogue row when one exists. Record in the privacy model that
an instrument's symbol and name come from the first importer's file and are visible to other
users.

### 4. Two equal movements on one day at different times: the second is not imported, and the preview says it will be

Severity: **fix before public sign-up**; fix before the first real generic CSV or Trading 212
import. Confirmed (run).

Where: `src/lib/import/formats/generic-csv.ts:142-144` and
`src/lib/import/formats/trading212.ts:225-227` (the occurrence counter is keyed on the full
timestamp); `src/lib/ledger/dedup.ts:7` and `:34-45` (the dedupe key keeps only the day).

A row without a file id is numbered among "identical" rows, but the format calls two rows
identical only when their times match to the second, while the dedupe key drops the time. Two
deposits of 100.00 on one day at 09:15 and 14:30 both get occurrence 1 and therefore the same
identity. Probe against Postgres: the preview reported two new rows and no warning; the commit
inserted one and marked the other `CONFLICT` on `tradeDate`; the ledger held one deposit. The
same holds for two equal dividends, fees, or interest lines on one day, and for Trading 212 rows
without an `ID` (dividends). Neither format has a self-check, so nothing notices; the only sign
is a conflict count after commit. The raw file is kept, so a re-import after the fix recovers the
row.

Why the tests miss it: the fixtures' identical rows share a timestamp.

Smallest sound fix: number occurrences by exactly the facts the dedupe key hashes (the day, not
the instant), so the second row is occurrence 2. Add an assertion in the upload tests that for
every fixture the commit's counts equal the preview's when nothing else changed, and classify
within-file collisions at preview as the commit does, so a preview cannot promise a row the
commit will refuse.

### 5. The generic CSV and Trading 212 formats discard the sign of an amount

Severity: **improvement**; fix with finding 4. Confirmed (run).

Where: `src/lib/import/csv.ts:75-89` (`signedAmount`), used at
`src/lib/import/formats/generic-csv.ts:134`; `src/lib/import/formats/trading212.ts:211-217`.

The amount's direction comes from the action word alone, and the cell's own sign is thrown away
with `abs()`. Probe: an `Interest` row of -3.21 (interest charged) became +3.21 of interest
income; a `Fee refund` of 2.00 became a fee of -2.00; a Trading 212 `Deposit` of -50.00 became a
deposit of +50.00 and a sale with a negative total became positive proceeds. Each is a wrong cash
figure in the ledger with no self-check to catch it. The Trading 212 format already holds out a
negative dividend; the same care is missing elsewhere.

Smallest sound fix: when a cell's sign contradicts the direction its action implies (negative for
deposits, sales, dividends, and interest income; for the generic format, keep the sign of
interest, which runs both ways), hold the row out with that reason instead of flipping it.

### 6. A sign-in that overlaps sign-out everywhere, a password change, or recovery leaves a session row behind

Severity: **improvement**. Confirmed (run).

Where: `src/app/api/auth/login/route.ts:22-26`, `src/lib/security/accounts.ts:161-187` (the user
row, with its epoch, is read before the derivation), `src/lib/security/session-store.ts:43-51`
(`createSession` inserts without looking at the epoch), `src/lib/security/session.ts:53`
(a stale-epoch row is refused but not deleted).

Sign-in reads the user, spends a few hundred milliseconds in scrypt, and then creates the session
row. If sign-out everywhere (or a password change, or recovery) commits in between, its
`deleteMany` has already run, and the new row is created afterwards with a cookie carrying the
old epoch. Probe: after `signIn`, then `signOutEverywhere`, then `createSession` with the
sign-in's result, one session row existed for the user, and it unwrapped under the cookie's key.
The application refuses that cookie (the epoch check), so nobody is signed in. But the promise is
stronger than that: "ending a session deletes its row, after which that cookie opens nothing,
even with `AUTH_SECRET`". Here a row survives for seven days that, with the cookie,
`AUTH_SECRET`, and the database, yields the data key. The window is one derivation wide and the
person must already know the password, so this is a gap in a stated guarantee, not a practical
attack.

Why the tests miss it: every session test runs its steps one after another.

Smallest sound fix: create the row in a transaction that first locks the user row
(`SELECT "sessionEpoch" ... FOR SHARE`) and refuses when the epoch is not the one going into the
cookie; the endings update the user row first, so the two cannot interleave. Delete the row when
a request is refused for a stale epoch.

### 7. The Holdings search box writes what the user types into the URL

Severity: **improvement**, with a correction to the privacy model. Confirmed (read).

Where: `src/components/analytics/holdings/register.ts:63-71`, `:118`, `:143-150`;
`src/components/analytics/holdings/useRegisterState.ts:47-58`.

The register keeps its search text in the query string as `q`. Typing replaces the history entry
without a request, but the parameter then travels to the server with the next navigation that
keeps it: a status tab (`setStatus`), a reload, a change of period or scope, or the breadcrumb
back from a holding (`holdingsReturnHref` restores it from `sessionStorage`). A search is usually
a holding's name or ticker, so the hosting platform's access log learns what earlier finding 12
was fixed to keep out of it. Rule 3 says nothing private appears in a query string.

Why the tests miss it: the log canary searches addressed URLs for catalogue ids and its own
canaries; it does not render client components, and no test types into the box and reads the URL
for the text.

Smallest sound fix: keep `q` in component state and `sessionStorage` only (it is already saved
there), never in the URL.

### 8. Failed and abandoned uploads leave sealed rows the user cannot remove, and nothing bounds a user's storage

Severity: **improvement**; the quota before public sign-up. Confirmed (read).

Where: `src/lib/import/statements.ts:216-239`, `src/app/imports/page.tsx:28`,
`src/lib/ledger/ingestion.ts:622-670`.

Discard removes a staged batch with its rows and file. These are left with no way to remove them:

- a file that failed to parse (`FAILED` raw payload, no batch; not listed on the Imports page);
- a file whose staging failed after it was stored (a `PENDING` payload with no batch, for
  example after a transaction time-out or the crash in finding 1);
- a staged batch older than the twenty most recent (the page lists twenty);
- a staged batch sent to the rollback route, which marks it `ROLLED_BACK`; discard then refuses
  it.

All of it is the user's own data, sealed, and present in their export, so this is not a leak. It
is a promise the Imports page cannot keep ("discard deletes the uploaded file") and unbounded
growth: one upload can store its file plus up to 20,000 staged rows that each repeat the row's
cells, and nothing limits uploads per user. The export and the Imports page also decrypt every
payload in one request, so a user with many large uploads can make their own export fail.

Smallest sound fix: list unbatched and failed payloads on the Imports page with a delete button
(`deleteRawPayloadIfUnreferenced` already checks references); let discard take a staged batch of
any age; refuse the rollback of a batch that was never committed. Before public sign-up add a
per-user cap on stored upload bytes and staged batches.

### 9. What the scrypt cap gives, and what it does not

Severity: **improvement**; covered by the platform rate limits already ruled. Confirmed (read).

Where: `src/lib/security/scrypt-gate.ts:55-87`.

Answering the brief's question directly. An anonymous caller who keeps about ten sign-in
requests in flight (two slots and the eight waiters) keeps every sign-in from an unknown browser,
every sign-up, and the unknown-address path out for as long as the flood lasts, per instance;
service returns within one derivation of the flood stopping, and no counter or stored state
changes. Known browsers and the signed-in re-checks keep working through the reserved slot, one
at a time: the eight-place waiting list is shared, so while the flood keeps it full a second
simultaneous trusted caller is refused at once instead of waiting.

Two things the header comment does not say:

- The reserved slot is reserved from anonymous callers only. A trusted caller may take any of
  the three slots (`canTake`, line 56), and "trusted" includes anyone signing in to their own
  account from a browser that holds its known-device cookie. One account holder who signs in to
  their own account in a loop with the correct password is never throttled, takes all three
  slots, and locks every other password operation out, the owner's known browser included. Each
  such sign-in also adds a session row; rows are bounded only by expiry.
- A slot is held across the database calls inside the gated work, so a slow database lengthens
  every hold.

Smallest sound fix: allow one derivation in flight per user in the trusted lane, give that lane
its own short waiting list, and cap live session rows per user (delete the oldest beyond, say,
twenty). The per-address and per-user platform limits remain the real control.

### 10. Parser assumptions a self-check cannot notice

Severity: **improvement**. Confirmed (read) unless marked.

- **Day and month order.** A date with slashes is read as `DD/MM/YYYY`
  (`src/lib/import/formats/values.ts:76-83`). A file written month first is silently read with
  day and month swapped wherever the day is twelve or less, and only the other rows are held
  out. The broker guide states the expected order. Safer: when any slash date in the file is
  impossible as day-first, refuse the file as ambiguous instead of holding out those rows.
- **Statement time zone.** Interactive Brokers trade times and the evidence's as-of time are
  read as US Eastern (`src/lib/import/ibkr-statement.ts:271`), and the format offers no option.
  A statement written in another zone shifts every trade by hours, which can move a trade to the
  neighbouring day; cash and position totals still agree, so the self-check passes. Suspected: I
  did not confirm what zone a given account's statement uses.
- **Rows with the wrong number of cells.** `relax_column_count` accepts them and no format
  compares a row's length with the header's. A row shifted by an unquoted comma is usually held
  out because text lands in a number column, but a truncated last line whose amount was cut
  short can be read as a smaller amount. Hold out any row whose cell count differs from the
  header's.
- **Amount currency guessed from the price currency.** The generic format takes the amount's
  currency from the price-currency column when there is no amount-currency column
  (`generic-csv.ts:119`). For a file that quotes prices in the instrument's currency and totals
  in the account's, every amount gets the wrong currency. Use the account's currency, or hold the
  row out when the two differ.
- **Pence written `GBp`.** Currency codes are upper-cased before comparison
  (`generic-csv.ts:119`, `:130`; `trading212.ts:188`), which turns `GBp` into `GBP`, so a pence
  price would be kept as a pounds price, a hundred times too high. Trading 212 writes `GBX`, so
  this bites only a generic file. The price feeds estimates and the cross-check, not cash.
- **Fallback between alias columns.** When a file has two columns that both match one field
  (`Total` and `Value`, say), an empty cell in the first silently takes the second
  (`generic-csv.ts:94-100`), and both are listed as read.
- **Twelve decimal places.** `storedNumeric` rounds a quantity or price beyond twelve places
  without a note (`src/lib/vault/rows.ts:194-198`). This predates WP6; a held-out row or a note
  would match "nothing economic is silently changed".

### 11. Small hardening items

Severity: **improvement**. Confirmed (read).

- `checkOrigin` accepts `APP_URL` as well as the request's own origin, and `APP_URL` defaults to
  a localhost address (`src/lib/env.ts:17`). A production deployment that leaves it unset accepts
  mutating requests whose `Origin` is that localhost port. The session cookie is `SameSite=Lax`,
  so this reaches only the routes that need no cookie (sign-in), from a page on the victim's own
  machine. Refuse to start in production with the default, as is done for `AUTH_SECRET`.
- The application sends no `Strict-Transport-Security`, `Cross-Origin-Opener-Policy`, or
  `Permissions-Policy`. The platform adds the first on its own domains; add it to WP7's header
  check, and consider the other two.
- `next.config.mjs` still sets `experimental.serverActions.bodySizeLimit: "8mb"` although no
  server action exists (grep for `"use server"` finds none). Remove it, so a future action does
  not inherit an 8 MB body by accident.
- The preview, commit, rollback, and discard routes log nothing about their own failures,
  including a 500 (`jsonError` only; the follow-up after a commit logs its own statuses). That
  is right for privacy, and it means a failing import leaves no trace for the operator. Log
  `safeError(error)` with the user id for 5xx outcomes of those four routes.

## What I checked and found sound

Sessions (confirmed by reading every path; the auth integration tests cover each):

- **Forgery.** A cookie made with `AUTH_SECRET` alone names no row, or a row its invented key
  cannot unwrap; the unwrap is AES-GCM bound to the purpose `data-key:session` and the user id,
  and the result must still unwrap the user's private key.
- **Across users.** The row is looked up by id and user id together, and the wrap is bound to
  the user id, so one user's cookie and another's row never combine.
- **Extension.** Nothing refreshes a session: the cookie's expiry is inside the encrypted token
  and the row's is fixed at creation. A database writer can lengthen `expiresAt`, but the token
  still expires unless they also hold `AUTH_SECRET` and a captured cookie, which the privacy
  model already names.
- **Replay after an ending.** Sign-out deletes the row whatever else happens; the other three
  delete every row with the epoch bump in one transaction. After any of them an old cookie finds
  no row (apart from finding 6).
- **Creation.** `createSession` has four callers, each directly after `signIn`, `signUp`,
  `recoverAccount`, or `changePassword` returned success. A failure between creating the row and
  setting the cookie leaves a row whose key was never sent to anyone and is zeroed.
- **The sweep** deletes by expiry alone, in one statement, with no key and no read.
- **A database writer** can delete rows (signing users out), lengthen or shorten expiry, and
  restore a row they saved earlier (reviving a sign-out for someone who holds that cookie, within
  the token's life). They cannot make a row that unwraps without a session key, and copying a row
  to another id or user gives nothing. A reader learns the number of sessions and their times,
  which the privacy model lists.

Instrument tokens: a token is the user's own keyed hash, so another user's token resolves to
nothing, and resolution looks only in the caller's own rows and re-derives the index from the
decrypted row before trusting it (`src/lib/vault/repos/transactions.ts:390-395`). An unknown
token and one the user never held answer alike. The admin link route checks the role from the
user row on both methods and returns catalogue and provider data only; it does show an admin the
whole catalogue, which is the union of what all users hold (see the privacy-model notes).

Content-Security-Policy and headers: the nonce is 16 random bytes made per request in the proxy
and never cached (every page is dynamic; the root layout awaits `connection()`). The page policy
has `'strict-dynamic'` with the nonce, `object-src 'none'`, `base-uri 'none'`, `form-action
'self'`, `frame-ancestors 'none'`, and `connect-src 'self'`; `'unsafe-eval'` and the websocket
sources are added only when `NODE_ENV` is `development`. `style-src 'unsafe-inline'` is the one
concession and is explained; I found no HTML injection sink (no `dangerouslySetInnerHTML`, no
`innerHTML`). API responses get `default-src 'none'`. I did not see the headers on a real
response; that is on WP7's checklist.

The upload path's byte limits: a declared length over the cap is refused unread; otherwise the
count is kept while reading and the stream cancelled at the cap (Next.js itself buffers at most
10 MiB of any body ahead of the proxy, `proxyClientMaxBodySize`). The file must start with the
gzip magic bytes, inflation stops at 16 MiB through `maxOutputLength`, and decoding is strict
UTF-8. The multipart parser works on the bounded buffer. The commit route reads at most 1 KiB.
What is missing is a bound on rows before parsing (finding 1).

Where parser and self-check messages go (traced from every `throw` and every `hold`): to the
4xx response of the request that uploaded the file; to the sealed raw-payload error; to the
sealed batch summary (held-out rows, problems, notes, warnings) and sealed import rows; and to
the user's own export. No module under `src/lib/import/` or `src/lib/ledger/` and no import
route calls the logger; the only log lines an import produces are the follow-up's
(`src/lib/valuation/jobs.ts`: a user id, statuses, counts, and `safeError`). A 5xx carries a
fixed message, and none of the text reaches a URL or a shared table. The Interactive Brokers adapter turns any error from its parser into a 4xx with
that error's message, which can quote a cell; it goes to the same places.

Evidence, discard, and rollback: every lookup and every delete is scoped by the caller's user id
(`getImportBatch`, `deleteStagedImportBatch`, `deleteRawPayloadIfUnreferenced`,
`deleteTransactionsOfBatch`, `deleteSnapshotSetsOfPayload`, and the raw `UPDATE` in
`updateImportRows`, which joins on the owner). Another user's batch id answers 404.
`storeStatementEvidence` accepts only the batch's own payload while the batch is staged. Discard
deletes the payload only when nothing references it, in the same statement. I found no way to
alter or delete another user's rows.

The Interactive Brokers parser as money code: every number goes through one strict pattern into
`Decimal`; no float, no `Number()` on a money cell; a trade's amount is proceeds plus commission
in the currency moved; a currency conversion is two legs plus its commission; unknown sections,
other asset classes, and unreadable cells are held out and then show up as a self-check
difference; identities include the exact time and an occurrence number. Decimal precision is 40
digits, so sums of statement figures are exact.

Caching and vault use, every route and page: every API response, including refusals and the
export, is `private, no-store` (the log canary asserts it for each); every page that reads
private rows is `force-dynamic`; no `revalidate`, `"use cache"`, or data-cache call exists.
Every route that reads or writes private rows takes the request's `VaultContext`; the two that
take only the identity (`/api/auth/me`, the admin link listing) read no private row.

Module-level state: constants; the logger's sink; the scrypt gate's two counters; the row-id
clock and counter; the analytics dependency holder (a Prisma client and functions); three
`WeakMap`s keyed by per-request objects. No key, context, or decrypted value.

Outbound requests: only the three market-data providers, through one `fetch` wrapper. See
finding 3 for what the symbol and identifier can contain.

The daily cron: bearer-authorised in constant time, refused when the secret is unset; it sweeps
expired sessions by expiry and runs the shared market-data refresh, which resolves nothing and
reads no private table (the integration test with a recording client covers that).

Both suites pass at this commit: 1,008 unit tests and 311 Postgres integration tests, the
counts WP9 reported.

## Remaining gaps in the guardrail tests

| Test | A regression it catches | A regression it misses |
|---|---|---|
| Manifest: every `String` and `Json` field of a shared model names its source | A new text or JSON column on a shared model with no declared source, or declared as derived from a user | A column declared `system` or `provider` that in fact holds a user-derived value (the rule is a declaration, not a measurement); a user-derived number, boolean, or date (an anchor count as an `Int` names no source and passes); anything `statement` lets through (finding 3) |
| At-rest with market data (`market-data-at-rest.test.ts`) | A trade date, a margin around one, a ratio, a deviation, or an anchor count written to any shared table by resolution, the out-of-range candidate, or a manual link | A derived value it does not list (a trade currency, a count per year); free text from a file in `Instrument.name`, the symbol, or the fetch audit; paths it does not drive (the prepare route's budgeted steps, the scheduled refresh) |
| Tamper cases from the manifest (`vault-tamper.test.ts`) | A copy the manifest lists with no case; a removed `checkCopies` entry for a listed field | A plaintext column with economic meaning that has no copy and is not listed; a copy added in code but not written in the manifest's "(authenticated copy)" wording, which the generator reads as text |
| Route discovery by module exports (log canary) | A new route file, or a handler exported in any form, that the run does not drive | A branch of a driven handler that the run does not reach; anything a client component does (it walks server components only), such as a link built in the browser or the search text in finding 7; the real Next.js request path, the proxy's headers on real responses, and the platform |
| No catalogue id in a path, query, or rendered link (log canary) | A server-rendered `href` or a route parameter carrying a catalogue instrument id | The same in a client component's link; any other private text in a URL |
| Session tests (`auth.test.ts`) | Removing the row deletion from sign-out, sign-out everywhere, password change, or recovery; accepting an expired or foreign row | Two operations that overlap (finding 6); what the database's own history keeps |
| Scrypt cap test | Removing the cap, the reserved slot, or the refusal before the throttle claim | A flood from an account holder in the trusted lane (finding 9); the shared waiting list |
| Recovery-code reissue tests | A reissue that skips the password check, leaves the old code working, or ends sessions | Two concurrent reissues, or a reissue racing a recovery: nothing exercises the conditional update |
| Debug-window test | A window honoured without a valid tag, for another user, or beyond 120 minutes | A saved window restored after the user closed it early |
| Header tests (`headers` unit tests) | A change to the policy string or a mismatch between `next.config.mjs` and `STATIC_SECURITY_HEADERS` | A response that reaches the browser without the policy (a path the matcher skips, a platform that strips or caches it) |
| Upload limit tests | A removed body cap, gzip requirement, inflation cap, UTF-8 check, or row limit | Many short lines (finding 1); the cost of parsing before the row limit |
| Statement upload tests | A changed mapping for the fixtures' rows; evidence stored outside its batch's commit; rollback leaving evidence | A preview whose counts the commit does not deliver (finding 4); amounts whose sign contradicts the action (finding 5); two users and one catalogue (finding 2) |

Additions worth making: a test that every fixture's commit counts equal its preview counts; a
two-user catalogue test (same ticker, different identifiers; same identifier, different names);
an upload of many short lines with a time and memory bound; a session test that interleaves
sign-in with each ending; a component test that types into the Holdings search and asserts the
URL does not change; a format-level property test that a held-out or imported row never has an
amount whose sign differs from the cell's without a recorded reason.

## `docs/PRIVACY_MODEL.md`: statements the code does not deliver, and leaks it omits

1. **"The promise", third bullet, and "Session".** "Ending a session ... deletes its row, after
   which that cookie opens nothing, even with `AUTH_SECRET`" needs two qualifications. A sign-in
   overlapping the ending can leave a row (finding 6, until fixed). And a deleted row lives on in
   whatever history the database keeps: point-in-time restore, write-ahead log, backups, and
   pages not yet vacuumed. Someone with that history, the cookie, and `AUTH_SECRET` recovers the
   data key until the history's retention ends. "What it does not give" mentions a backup of the
   user row and a cookie captured with its row; say the same of session rows in the provider's
   history, and set the provider's retention with that in mind (WP7).
2. **"What it does not give", database writer.** Add the session table: a writer can sign users
   out by deleting rows, and can restore a saved row to undo a sign-out for whoever holds that
   cookie.
3. **"Three classes of data", shared reference data, and rule 4.** An instrument's symbol, ISIN,
   and name are whatever the first importer's file held in those columns, unvalidated; a
   description column can become the shared name; the same strings are sent to the price and
   identifier providers and stored in the fetch audit (finding 3). The private-data list includes
   "descriptions", which this contradicts for the generic format.
4. **"Known residual leaks", "Catalogue timing".** "Catalogue rows ... carry only day-granular
   dates and no user id" is not true of `InstrumentMarketLink.manualByUserId`, which holds the
   admin's user id; with a non-null `priceCheckPassed` it says that this admin has priced trades
   in that instrument.
5. **"Known residual leaks", missing entry: the catalogue across users.** The leaks are written
   from the point of view of someone reading the database. Another signed-in user also learns
   from the catalogue: a file naming an identifier that is already there resolves to the existing
   row and shows its existing name, and a ticker that is already there with a different
   identifier refuses the commit (finding 2). An `ADMIN` sees the whole catalogue through the
   link route, which with few users approaches "what the others hold". "No admin view of another
   user's portfolio" is true per user, not of the union.
6. **"Known residual leaks", "URLs", and rule 3.** The Holdings search text travels in the query
   string (finding 7).
7. **"Debug mode".** "A database writer can set the column but cannot make a window that opens
   logging" is true; add that a writer can restore a window the user closed early, until its
   original end.
8. **"Rules for code" 5.** Still accurate. Worth adding that the import routes log nothing about
   their own failures, so the always-on diagnostics do not currently include them (finding 11).
