# Privacy Model

This is the design that every change must preserve. It describes the target; `docs/PLAN.md`
says which parts are built.

## The promise

Each user's financial data is encrypted at rest with a key that only their password (or
their recovery code) can unlock. The server decrypts it in memory while handling that user's
signed-in requests and at no other time.

What that gives a user:

- Someone who reads the database, a backup, or the database host's storage sees ciphertext.
  That includes the operator.
- The operator's own tools cannot read a signed-out user's data. There is no admin view of
  another user's portfolio and no operator password reset.
- Stolen server secrets do not decrypt the database without the user's password, recovery
  code, or a live session: a session cookie together with its session row. Ending a session
  (sign-out, sign-out everywhere, password change, recovery, expiry) deletes its row, after
  which that cookie opens nothing in the live database, even with `AUTH_SECRET`. A sign-in that
  overlaps one of those endings cannot leave a row behind (the row is created only while the
  user's epoch is the cookie's). A deleted row still lives on in whatever history the database
  keeps (see "What it does not give").

What it does not give:

- It is not zero-knowledge. Plaintext exists in server memory during a signed-in request,
  and the hosting platform terminates TLS. Tested rules (below) keep it out of logs, caches,
  and URLs; they are discipline, not mathematics.
- It does not stop whoever controls deployments from shipping code that captures data while
  a user is signed in. No web application can promise that.
- A user who loses both password and recovery code loses their data.
- The data key never rotates. A password change, recovery, or sign-out everywhere does not
  shut out someone who already holds an older copy of the user row (a backup) together with the
  password or recovery code that was valid then, nor someone who captured a live cookie and its
  session row together. Rotating the data key at recovery would close the first; it costs a
  re-encryption of everything the user owns and is not built.
- A deleted session row lives on in the database's own history: point-in-time restore, the
  write-ahead log, backups, and pages not yet vacuumed. Someone who has that history, a cookie
  the row belonged to, and `AUTH_SECRET` recovers the data key until the history's retention
  ends. The provider's history retention is therefore set with that in mind (`docs/PLAN.md` WP7
  checklist; `docs/DEPLOYMENT.md`).
- Someone with write access to the database can deny service or lock a user out without
  reading anything: delete rows, change the account row's role, epoch, or throttle counters,
  replace the wrapped keys, or substitute the public key (which sign-in then refuses, failing
  closed). In the session table they can sign users out by deleting rows, and restore a row
  they saved earlier to undo a sign-out for whoever still holds that cookie (until the cookie
  expires).

User-facing wording must match this: "encrypted with your key; we cannot read it while you
are signed out", never "we can never see your data".

## Keys

All primitives come from Node's `crypto`. No custom cryptography.

| Key | Made from | Stored | Used for |
|---|---|---|---|
| Password master (64 bytes) | scrypt(password, per-user salt), parameters stored per user | never | split into the two keys below |
| Auth verifier (first 32 bytes) | password master | SHA-256 of it, on `User` | checking the password at sign-in |
| Wrapping key (last 32 bytes) | password master | never | wrapping the data key |
| Data key (32 random bytes) | generated at sign-up | wrapped twice on `User` (under the wrapping key and under the recovery key), and once per live session in its `Session` row (under that session's key) | root of every per-user key |
| Session key (32 random bytes) | generated at each sign-in | only in that session's cookie | unwrapping the data key from the session row |
| Recovery key | HKDF of a random recovery code shown once at sign-up | never (only the wrapped data key) | recovering after a forgotten password |
| Payload key, index key | HKDF-SHA256(data key, distinct labels) | never | AES-256-GCM payloads; HMAC-SHA256 blind indexes |
| User key pair (X25519) | generated at sign-up | public key in plaintext; private key wrapped under a data-key subkey | reserved: lets a future background job deposit data for a signed-out user (see "Future live connections") |

- A password change re-wraps the data key; no data is re-encrypted. It bumps the user's
  session epoch, which invalidates other sessions.
- Recovery uses the recovery code to unwrap the data key, sets a new password, and issues a
  new recovery code. It ends every session.
- A recovery code is shown once. A signed-in user can issue a new one from Settings after
  re-entering their password (the old code then stops working), so a code whose response was
  lost can be replaced. Sign-up, recovery, and Settings continue only after the user types the
  code's last two groups back.
- Sign-in and recovery check the stored public key against the one the unwrapped private key
  gives, and refuse on a mismatch.

## Session

Sign-in verifies the password, unwraps the data key, and starts a session:

- A **session row** (`Session`) holds the data key wrapped under a random 32-byte session key
  (wrap purpose `data-key:session`, bound to the user id) and an expiry seven days out.
- The **session cookie** is an encrypted token (JWE, `dir` + `A256GCM`, key derived from
  `AUTH_SECRET`), `HttpOnly`, `Secure`, `SameSite=Lax`, seven days, holding the user id, the
  session id, the session epoch, and the session key. It does not hold the data key.
- Each request decrypts the cookie, loads the session row, refuses a missing or expired one
  (deleting the expired row), unwraps the data key with the cookie's session key, checks the
  epoch, proves the key against the user's wrapped private key, derives the subkeys, and builds a
  request-scoped vault context. The context is passed explicitly; it is never stored in module
  state.
- A session row is created in a transaction that first locks the user row (`FOR SHARE`) and
  refuses when the epoch is not the one going into the cookie. Sign-out everywhere, password
  change, and recovery update the user row (bumping the epoch) before deleting rows, so a
  sign-in that overlaps one of them either sees the new epoch and creates nothing, or commits
  first and has its row deleted with the rest. A user keeps at most twenty live rows; a new
  sign-in beyond that deletes the oldest.
- Sign-out deletes that session's row. Sign-out everywhere, password change, and recovery delete
  all of the user's rows and bump the epoch, in one transaction. A request refused for a stale
  epoch deletes its row. Sign-in sweeps the user's expired rows, and the daily cron deletes every
  expired row by its expiry alone, reading no row.
- Decrypting a user's data therefore needs the database plus the password, the recovery code,
  or a live session: a cookie whose row still exists, together with `AUTH_SECRET` to open the
  cookie. `AUTH_SECRET` alone signs nobody in: a forged cookie names no row, or a row its
  invented key cannot unwrap. It does let its holder mint known-device cookies for any user id
  (a separate sign-in throttle lane, which they could also keep blocked).

## Three classes of data

**Shared reference data** has no user id and is plaintext: institutions, the instrument
catalogue and its aliases, listings, daily closes, splits, FX rates, live quotes and live
exchange rates (`MarketQuote`, `LiveFxRate`, WP31), market links, the shared needs
(`InstrumentMarketNeed`, `FxCurrencyNeed`, `ListingNeed`), benchmarks, the cache of model listing
suggestions (`ListingSuggestion`), and the audit of market-data fetches.

- An instrument's symbol, ISIN, and name come from the first importer's file, and other users
  whose files resolve to that instrument see them. Every format checks them at its boundary and
  holds the row out otherwise: a symbol of a ticker's shape, an ISIN of twelve characters with a
  check digit that agrees, a name of at most 120 printable characters; a description column is
  never read as a name. The catalogue refuses such text from any other caller
  (`src/lib/ledger/identifiers.ts`). Once resolution has the identifier provider's answer, the
  catalogue row takes the provider's name instead of the file's. Only a symbol and an identifier
  of those shapes are sent to a provider and stored in the fetch audit. An ISIN search's audit
  row keys on the ISIN and reports only the symbols the provider returned.
- Provider answers are checked before a shared row stores them, because those rows are
  plaintext and another user may later read them: a candidate symbol must have a ticker's shape
  whichever provider named it, and a chart's currency, exchange code, and instrument type and
  OpenFIGI's exchange code, security type, and market sector are dropped when they do not look
  like one. The ISIN search follows no redirect (so its answer comes only from the configured
  host) and reads at most 256 KiB of the answer.
- Institutions come only from the seeded catalogue. An import never creates one: a broker the
  user names that is not in the catalogue exists only as the slug sealed in the account's
  payload, and broker-scoped instrument aliases are kept only for catalogue brokers.
- A market link is resolved in one user's request and cross-checked against that user's
  trades, but stores only the outcome: status, method, listing, provider hints, whether the
  cross-check passed, and candidate details that are fixed text or what the provider said. The
  figures (anchor counts, ratios, deviations, ledger dates, trade currencies) go back in that
  request's response only. Every other user's valuation runs the same cross-check against their
  own trades in their own request; a failure values that user's position from ledger prices
  (an estimate, with an issue), never from the link.
- A user's own listing choice (WP28) is private and never writes the shared market link: the link
  keeps its own rules for which sources may decide a listing for every holder, and no shared row
  says which listing any user chose. What a choice leaves in shared tables is the listing itself
  (provider, symbol, the provider's currency and closes) and its need (`ListingNeed`: the
  listing and 1 January of the year it is needed from, with no user id and no instrument), so the
  daily refresh keeps the listing fresh without reading a private row. Checking a listing stores
  its closes as shared reference data, as resolution does, and writes no choice.
- The page-open price refresh (WP30) reads the user's instrument ids and listing choices through
  the ledger loader in the user's request and passes only shared listing ids on; from there it
  reads and writes shared reference data only (an integration test runs it through a recording
  client and fails on any private table). Which listings were topped up, and when, is shared:
  `MarketSymbol.lastTopUpAt` and the fetch audit name listings, never a user. A listing held by
  one user only does show in that audit as asked for at a time that user opened a page, as a
  listing a user alone resolved or chose already does through its chart fetches.
- Live prices (WP31) add a listing's latest trade (`MarketQuote`: listing id, price, the
  provider's currency text, trade time, session, delayed flag, fetch time) and each currency's
  live rate against the euro (`LiveFxRate`), with no user id. The same requests ask for the euro
  pair of every currency any user or listing needs (`neededFxCurrencies`), never only the
  requesting user's, so the pairs say nothing about that user. Which inputs a user's build used is
  private: the build's live lists are inside its sealed summary, and pages read them from there.
- A model suggestion (WP29) is built from one instrument's shared catalogue facts only, and
  cached once per instrument for every user (`ListingSuggestion`); the answer is shape-checked
  and becomes at most a candidate that must pass a price check, never a link by itself.
- A listing's quote currency is the provider's answer or an admin's statement, never one inferred
  from a user's trades: a listing whose provider states no currency is not linked automatically,
  so no user's trade currency reaches a shared row. One an earlier build inferred
  (`currencyInferred` true) is cleared by the next market-data refresh.
- Every free-text and JSON field of a shared model records its source in the vault manifest
  (provider, operator, statement, system, or a shared need); none may be derived from one user's
  private data.

**Metadata** is plaintext on private rows because the database needs it to filter, order,
join, or enforce uniqueness:

- row ids and the links between a user's own rows (user, account, import batch, raw payload)
- timestamps, trade dates, and snapshot as-of dates
- statuses, dispositions, enum kinds and sources, transaction types
- row counts and sizes
- blind indexes (below)
- email, role, and display preferences (base currency, time zone, default benchmark,
  concentration threshold)

**Private data** is everything else, encrypted per row: amounts, quantities, prices, fees,
taxes, FX rates on trades, currencies, which instrument a row refers to, account names,
numbers, types and institutions, descriptions, broker reference ids, uploaded files and their
names, parse errors and held-out rows, broker evidence, reconciliation results, the valuation
cache, valuation issues, classification overrides, and which deposits and withdrawals the user
linked as, or dismissed as, transfers between their own accounts (`TransferDecision`: only its
kind and creation time are plaintext; each row it names, and that row's date, currency, and
amount, are sealed; its `TransferLinkEnd` rows hold only the link's id and an end's blind
index), and how the user chose to price an instrument (`UserListingChoice`: the instrument,
the listing's provider and symbol or "no market price", how the listing was found, the user's
own price check when they chose it, and when are sealed; only the row id, the instrument blind
index, the revision an editor sends back, and the row's times are plaintext).

The line can move. A field becomes metadata only with a reason recorded in the vault
manifest; the default for a new field is private.

## Encryption format

- Payloads: AES-256-GCM with a fresh random 96-bit nonce. Envelope: one version byte, the
  nonce, the ciphertext, the tag. A flag in the version byte marks a compressed payload
  (uploaded files are compressed before encryption; the valuation cache is compressed by its
  own encoder and sealed as it is).
- Additional authenticated data binds each ciphertext to its table, column, row id, and
  user id, so a ciphertext cannot be moved to another row or user. Row ids are therefore
  generated before the insert.
- The same value encrypts to different bytes every time. Equality on encrypted values is
  never used; blind indexes are.

## Integrity

Authenticated encryption protects each payload: a changed or transplanted ciphertext fails
to open. Plaintext metadata columns are not protected that way, so the ledger must not
depend on them alone.

- A payload carries its own copy of every plaintext column that has economic meaning (for a
  transaction: account, type, trade date, source). The vault compares the copies on every
  read and fails loudly on a mismatch. The plaintext column is an index of the record; the
  payload is the record.
- The ledger replays in order of each row's trade instant, its type's rank within a day, then its
  import identity (`compareLedgerOrder`), all read from the sealed payload, so the order of rows
  that share an instant cannot be changed through a plaintext column.
- The valuation snapshot carries an authenticated copy of its keyed inputs fingerprint, so an
  older build restored under the current fingerprint fails to read instead of showing old
  figures as current.
- A manual evidence set's `statedOffset` (the UTC offset its time was typed in) is sealed, so
  its value cannot be changed, but its presence is not authenticated. Someone with write access
  to the database can null it, and that set's comparison then falls back to the legacy rule:
  the rows through the end of its UTC day.
- Not detected: someone with write access to the database deleting rows or restoring an
  older version of a row. Uploaded files are kept, so a ledger can be rebuilt and compared,
  but nothing alerts on such a change today.
- Not protected at all: shared reference data (closes, FX rates, splits, market links,
  instrument names, institutions) and the user's preferences (base currency, time zone, default
  benchmark, concentration threshold). They are plaintext and unauthenticated, and every
  valuation figure depends on them. On the account row, `role` (a writer could make themselves
  an admin), `sessionEpoch`, the throttle counters, and the public key (checked at sign-in, see
  "Keys") are plaintext. Smaller links (`Transaction.importBatchId` and `rawPayloadId`,
  `ImportRow.transactionId`, batch status and counts, `RawPayload.replayStatus`,
  `Account.isActive`, and the `createdAt` tie-break among evidence sets and reconciliation runs)
  change what a rollback deletes or refuses, which evidence wins a tie, or what the Imports page
  shows, not a ledger figure. A listing choice's `revision` only makes the user's next save or
  clear conflict (and the valuation rebuild); its instrument index is recomputed from the sealed
  instrument id on every read.

## Blind indexes

A blind index is `HMAC-SHA256(index key, domain label, value)`, stored in its own column.
It is stable for one user and different for every other user.

| Index | Value | Why the database needs it |
|---|---|---|
| Instrument reference | instrument id | filter, group, and join a user's rows by instrument; one classification override and one listing choice per instrument; also the instrument token URLs use |
| Import identity | the deterministic identity of an imported row | the unique constraint that makes re-imports idempotent |
| Account identity | institution and the account's durable key | one ledger account per real account |
| Content identity | hash of an uploaded file | noticing the same file uploaded twice |
| Valuation fingerprint | SHA-256 of a valuation's inputs (counts, timestamps, preferences) | telling a current valuation from a stale one, without storing a stable digest of the user's metadata |
| Debug-window tag | user id and the debug window's end | proving the user's key opened the window (not used for lookups) |
| Transfer end | a ledger row's account id and dedupe key | the unique constraints that make a row an end of at most one transfer link, in either role (`TransferDecision`'s per-role indexes and `TransferLinkEnd`'s key) |
| Transfer pair | both rows' account ids and dedupe keys, out then in | the unique constraint that records a dismissed pair once |

Indexes are never shared across users: a shared key would let the server look up who holds a
given instrument.

## Known residual leaks

Accepted for now, recorded so nobody mistakes them for guarantees:

- **Activity pattern.** Trade dates, transaction types, and counts per instrument token are
  visible. Dividend and split dates are public, so someone who deliberately matches a
  token's income rows against a dividend calendar could name many holdings. Amounts and
  quantities stay hidden. Mitigation if it matters later: encrypt the type, or omit the
  token on income rows.
- **Catalogue timing.** The instrument catalogue and the market-data fetch audit are shared
  and plaintext. With few users, a new catalogue row or fetch that coincides with a user's
  import reveals that the user holds that instrument. Catalogue rows (instruments, aliases,
  market links, institutions) carry only day-granular dates and no user id (no update time,
  a link's check and retry dates as days), with one exception: a manual link's
  `InstrumentMarketLink.manualByUserId` names the admin who set it, and with a non-null
  `priceCheckPassed` it says that admin has priced trades in the instrument. The fetch audit (`MarketDataFetch.startedAt`) and the
  listing rows (`MarketSymbol` times) stay exact, so a listing's first fetch can still be matched
  to the import that caused it. Live prices (WP31) make this finer: a listing's quote
  (`MarketQuote.fetchedAt`) and claim (`lastTopUpAt`) move at most every 5 minutes on a page open
  and every minute on a press of Refresh, so with few users a listing that only one user holds
  shows, to the minute, when that user opened a page or pressed Refresh. The live rates do not:
  every needed currency is asked on every refresh.
- **History depth.** Each market link records how far back prices are needed, rounded down
  to 1 January, which reveals the year someone first traded an instrument; so does
  `InstrumentMarketNeed`, the same need recorded by an import before any link exists. The shared
  list of currencies that need exchange rates (`FxCurrencyNeed`) does the same for currencies. Price
  and exchange-rate requests, and their audit, start at that need less a fixed 30-day lead,
  never at a trade's own date.
- **The catalogue across users.** The leaks above are what someone reading the database learns.
  Another signed-in user learns from the catalogue too: a file naming an identifier that is
  already there resolves to the existing row and shows its name (the identifier provider's once
  resolved, else the first importer's); a bare ticker already held by another instrument refuses
  nothing (a new identifier gets a new instrument). A catalogue broker's own ticker that another
  instrument holds under a different identifier is left off and reported back as a note
  (`UnattachedTicker`), and one whose holder has no identifier to compare, or a contract id that
  contradicts the ISIN, refuses the commit as a conflict to review; either answer tells the user
  someone imported that alias for another instrument. A row naming an instrument by a ticker alone
  that more than one instrument claims (a `symbol-shared` marker) is refused until it gives its
  ISIN, unless the user's own ledger already holds exactly one of those instruments; the refusal
  tells the user the same. What a user's ledger settles (which of several instruments or lines
  their row means) is never written to the catalogue, so one user's holdings do not change what
  another user's file resolves to. An `ADMIN` sees the whole catalogue through the market-link route,
  which with few users approaches "what the others hold": "no admin view of another user's
  portfolio" holds per user, not for the union.
- **Pass or fail.** A market link's `priceCheckPassed` and candidate outcomes say whether the
  resolving user's (or admin's) trades agreed with a listing, and whether that user's ledger had
  priced trades at all. When several listings pass, the one stored is the one those trades
  agreed with most closely, so the choice also says which of them was closer. No figure is
  kept. The order candidates are tried in, which the link stores, comes from the catalogue row
  and the providers' answers only, never from the user's trades.
- **One shared listing per instrument.** An instrument has one shared market link, so the first
  user whose resolution publishes chooses the default listing among those that pass, for every
  holder. The choice reveals nothing beyond itself (above): no figure, date, or currency of that
  user's is stored. It can price another holder from a venue they did not trade on; their own
  cross-check still runs, and a failure values their position from ledger prices. Since WP28 a
  holder can override it for themselves with their own listing choice, a sealed row of theirs
  that no shared row reflects (the chosen listing's need aside, below). The operator's remedy for
  everyone remains a manual link.
- **A chosen listing.** `ListingNeed` says that some user chose or confirmed that listing, and
  the year its need starts; never which user or which instrument. With few users, a need that
  appears with a listing nobody's link names points at a user's choice, and its first fetch's
  audit row and the listing's times (exact, as for every listing) can be matched to the request
  that made it, as resolution's can. Needs are only lowered and never deleted, so a choice later
  cleared still leaves its need. Checking or looking up a listing makes provider requests in the
  user's request, and their audit rows time an interest the same way.
- **Suggestions.** The `ListingSuggestion` row and its fetch audit say that someone asked about
  an instrument on that day and what the model answered; never who. A link the model's candidate
  helped publish stores the method `model_suggestion`, which says as much as a search match's
  method does.
- **Fetch audit keys.** An audit row's key names the request, never a count from a user's
  ledger: OpenFIGI's has the fixed key `openfigi mapping`. Its stored request body still lists
  the identifiers sent, as every audit body does.
- **Sizes and counts.** Ciphertext lengths, numbers of accounts, imports, transactions, and
  sessions, and session creation and expiry times.
- **Transfer decisions.** How many links and dismissals a user has recorded, and when. A link's
  two end indexes are HMACs of row names that appear nowhere else (the import identity index is
  another domain), so they do not say which ledger rows a link joins; equal indexes across a
  user's decisions say only that the same row was named twice (a dismissal and a later link of
  the same pair, which use different domains, cannot be matched to each other).
  `TransferLinkEnd` holds the same end indexes again, one row per end with its link's id, so it
  says nothing the link row does not. The number of
  links bounds how many of the user's deposits are transfers, which with the visible transaction
  types and dates narrows which rows they are.
- **URLs.** Pages and routes name an instrument by the user's own instrument token (their
  instrument blind index), never by its catalogue id, so the hosting platform's access log does
  not say which instruments a client holds. The admin's catalogue-wide market-link route takes
  the instrument in the request body. Account, batch, upload, and event ids, which resolve to
  nothing, still appear in paths and queries. The Holdings search text stays in the page's
  state and the tab's session storage and never reaches a URL.

## Rules for code

1. Private tables are read and written only through `src/lib/vault/`. Lint forbids direct
   Prisma access to them elsewhere.
2. No decrypted value and no key is ever stored in module-level state, a cross-request
   cache, the Next.js data cache, or a CDN-cacheable response. Private pages and routes are
   dynamic and send `Cache-Control: private, no-store`. Per-request memoisation only.
3. Nothing private appears in a URL path or query string. Row ids the system generates are
   fine; a catalogue instrument id is not (it names a holding through the shared catalogue):
   use the user's instrument token (`src/lib/ledger/instrument-token.ts`). The same holds for
   log fields: only allow-listed id keys (`userId`, `sessionId`, `runId`, `batchId`,
   `accountId`, `buildId`, `rawPayloadId`) with UUID- or cuid-shaped values are loggable, and no
   key ending in `Id` outside that list.
4. Outbound requests carry tickers, FIGI or ISIN identifiers, currency codes, and date
   ranges only, and a ticker or identifier only of its shape (`src/lib/ledger/identifiers.ts`):
   a format holds out a row whose symbol, ISIN, or name is not, and resolution requests nothing
   else. The requests are Yahoo's chart (a ticker and a date range), Yahoo's recent sessions
   (WP30: `/v7/finance/spark` with up to twenty tickers, a fixed five-day range and daily
   interval, the chart's fixed headers, following no redirect; made when a signed-in user opens
   an analytics page or presses Refresh, in their request, for the listings their valuation uses
   and the benchmarks, and since WP31 the euro pairs `EUR<CCY>=X` of every needed currency; the
   same class as the chart request, tickers and currency codes only), Yahoo's search (an ISIN
   whose check digit agrees, fixed flags, and fixed headers, following no redirect; made only by
   resolution, in the resolving user's request), OpenFIGI's mapping (a FIGI or an ISIN), and
   Frankfurter's rates (currency codes and a date range). A signed-in user's listing check and
   lookup (WP28) make the same chart, search, and mapping requests for the one listing or ISIN
   they typed, after the same shape checks, in their own request; the typed query is neither
   logged nor stored except as the provider request it became. Anthropic's Messages API (WP29),
   only when `ANTHROPIC_API_KEY` is set: one instrument's shared catalogue facts (name, ticker,
   ISIN, currency, exchange code, asset type, and the catalogue brokers its aliases name) with
   fixed instructions, made in a signed-in user's request but carrying nothing of theirs (no
   account, broker of theirs, id, email, amount, quantity, price, trade date, or who asked);
   Anthropic receives it under the operator's API terms. Unit tests pin each request's URL,
   and the search's headers and redirect mode too.
5. Logging goes through `src/lib/log.ts`. `console.*` is forbidden elsewhere in `src/`.
   A production log line carries only an event name, ids, counts, durations, statuses, and
   an error's class, code, and stack location. Never a raw error object or message from an
   unknown error: Prisma, Decimal, and parser errors can embed values. An error's `code` is
   kept only in known shapes (Prisma, Node system and `ERR_` codes, SQLSTATE, upper-snake
   constants). In production the console itself is guarded at server start: every
   function-valued property of the console (`log`, `error`, `warn`, `dir`, `dirxml`, `table`,
   `assert`, and the rest) is replaced, so what Next.js or a library prints (an error that
   escaped a page, with its message) is reduced to the same redacted form. Not covered: a module
   that captured a console method before the guard ran, direct `process.stdout.write`, and the
   hosting platform's own request handling and logging (checked on a deployment; see
   `docs/PLAN.md` WP7 and `docs/DEPLOYMENT.md` section 5, check 11). The import routes (preview,
   commit, rollback, discard, upload delete) log one such line, with the user id, for a 5xx
   outcome of their own, and nothing for a 4xx (whose message the user already has).
6. Background jobs (cron) have no user key. They may touch shared reference data only.
   Anything that needs a user's data runs inside that user's request.
7. Operations scripts that touch user data unlock with the user's password or recovery code.
   There is no operator bypass.

## Debug mode

- In development and tests, verbose logging is unrestricted.
- In production, detailed logging exists only per user, for a limited time, and only when
  that user turns it on in Settings (default 30 minutes). There is no global production
  debug switch; a production build ignores one.
- The window is stored with a keyed tag over the user id and its end (a blind index under the
  user's key) and is honoured only when the tag verifies and the window ends at most 120
  minutes ahead. A database writer can set the column but cannot make a window that opens
  logging; they can restore a window (column and tag) they saved earlier after the user closed
  it early, until its original end. No `log.debug` call exists in `src/` yet, so nothing is logged in detail today.
- The always-on diagnostics in rule 5 are meant to be enough to reproduce most problems with
  a user's own export.

## Guardrail tests

These are part of the design, not optional coverage:

- **Field manifest.** Every field of every Prisma model is classified as shared, metadata,
  index, or private. The test reads the schema and fails on an unclassified field, and on a
  free-text or JSON field of a shared model that names no source or a user-derived one.
- **At-rest canary.** The integration suite imports fixtures full of unique canary values,
  then dumps every column of every table and asserts that no private canary appears
  anywhere, and that instrument canaries appear only in shared catalogue tables. It includes a
  listing choice: the chosen symbol appears only in shared tables, and its `ListingNeed` row
  holds no user id and only a day date.
- **At-rest with market data.** Resolution runs with a provider that returns bars (an FX
  cross-check, a listing outside the ledger range, a manual link), and the shared tables are
  searched for trade dates, margins around them, ratios, deviations, and anchor counts.
- **Log canary.** The same run captures stdout, stderr, and outbound requests across every
  route (discovered by importing each route module and reading its exports), including forced
  failures, and asserts that no canary and no key bytes appear, and that no catalogue
  instrument id appears in any request path, query string, or rendered link. It drives route
  handlers and page loaders in-process with the console guard installed; it does not cover the
  platform's own request handling or logging.
- **Tamper cases.** Every authenticated copy the manifest lists has a case that changes the
  plaintext column on a real row and expects the repository read to fail. A listing choice's
  instrument index moved to another instrument, and its payload moved to another row, fail the
  read too.
- **Recent-sessions requests.** The page-open refresh runs through a recording client after the
  route's loader reads and touches shared tables only; its request carries exactly the tickers,
  the range, and the interval, with fixed headers and no body; its audit row holds no user id,
  email, account, instrument id, trade date, price, quantity, or amount
  (`tests/integration/market-data-privacy.test.ts`). The log canary drives the route.
- **Model requests.** The suggestion provider's request carries no canary of the user's (account
  names, amounts, dates, email) and no catalogue id, and the log canary drives the suggestion
  route with the key set and unset.
- **Debug switch.** A production configuration ignores a global debug flag.

## Future live connections

Statement upload is the only source today. The design keeps two doors open for direct broker
or aggregator connections, using platform credentials (never per-user API keys):

- **Sync while signed in.** The provider's per-user token is stored encrypted under the
  user's data key. A sync runs inside the user's request, so nothing weakens. Data is fresh
  when the user opens the app.
- **Background sync.** The token must be readable without the user, so it is encrypted
  under a server key, and fetched payloads are sealed to the user's public key in an inbox
  that the next signed-in request ingests. This weakens the promise for linked accounts:
  the server can fetch that broker's data at any time. It must be an explicit, per-account
  choice with honest wording.

Either way a connection feeds the same raw-payload and import-batch pipeline as an upload.
