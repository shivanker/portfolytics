# WP8 security review, 2026-11-28

Reviewed at commit `302e9c0` (branch `wp8-security-review`, a snapshot of `main`). Scope and
questions are those of `docs/PLAN.md` "WP8".

How to read the evidence labels:

- **Confirmed (run)**: I executed something that shows it (a throwaway probe, deleted afterwards).
- **Confirmed (read)**: I followed the code path end to end.
- **Suspected**: the code reads that way, but I did not execute the scenario.

What I ran: `npm ci`, `npm run prisma:generate`, `npm test` (96 files, 926 tests, all pass), and
throwaway unit probes for the logger, the console guard, the transaction fast check, and
`ExactSum`. I did not run the Postgres integration suite, a production build, or anything
against a deployment; claims about `next start` or the hosting platform are from reading
`node_modules/next` (16.2.6) only.

## Verdict

The cryptographic core keeps the promise as written: I found no way for someone holding the
database, a backup, or the server secrets to read a signed-out user's sealed values, no key that
is stored, logged, or kept beyond a request, and no ciphertext that opens under another row,
column, user, or purpose. It is ready for a first private deployment (sign-up closed, users the
operator trusts), provided the two platform checks in finding 7 are done on the first preview
deployment. It is not ready for public sign-up: shared tables hold more about a user's trades
than the privacy model admits (findings 1 and 2), a lost recovery code cannot be replaced
(finding 3), any user can influence shared reference data other users are valued with
(finding 4), and the auth routes need a rate limit (finding 5).

Nothing below blocks a private deployment.

## Findings

### 1. The shared market link stores figures derived from one user's trades, and an admin route returns them

Severity: **fix before public sign-up**. Confirmed (read).

Where: `src/lib/market-data/resolution.ts:118-181` (`crossCheckTrades`, `describePriceCheck`),
`:386-398` (candidate details), `:405-406` with `:283-294` (the FX fetch), `:745-758` (the
write); `src/lib/market-data/links.ts:136-152` (manual link write) and `:199-248`
(`listMarketLinks`); `src/app/api/market-data/links/route.ts:8-14`.

Symbol resolution runs in the importing user's request and cross-checks candidates against that
user's trades, which is right. It then writes the result into `InstrumentMarketLink`, a shared
plaintext table:

- `priceCheck.anchors` is the number of that user's priced buys and sells in the instrument.
- `priceCheck.medianRatio` (six places) is one specific trade's price divided by the public
  close whenever the anchor count is odd, and exactly the trade's price ratio when there is one
  anchor. Trade dates are plaintext metadata, so the price of that trade follows by
  multiplication. `medianDeviation` and `maxDeviation` say how far the user's fills were from
  the session range.
- A `no_bars_in_range` candidate records `ledger activity <first transaction − 3 days>..<last
  transaction + 3 days>`: the user's first and last dates in that instrument, to the day.
- `no_currency` and the `currencyNote` record which currencies the user traded it in.
- When stored FX does not reach back far enough, the cross-check asks Frankfurter for rates from
  seven days before the user's first priced trade, and the fetch audit stores that range
  (`MarketDataFetch.requestKey`, `report.range`). That date leaves the host and is not rounded
  to 1 January.

Who gets it: anyone who reads the database, and any `ADMIN` through
`GET /api/market-data/links`, which returns `priceCheck` and `candidates` for every instrument
in the catalogue, including instruments only other users hold. The privacy model says prices
and "which instrument a row refers to" are private, that there is "no admin view of another
user's portfolio", and that history depth leaks only as a year. An anchor count that equals the
number of BUY/SELL rows under one of a user's instrument tokens also names that token's
instrument directly.

Why the tests miss it: the at-rest test searches for literal canary strings and never runs
resolution (market data is off there and the rebuild is called with `backfill: false`); the
log canary's fake provider always answers "not found", so no candidate is ever cross-checked;
`market-data-privacy.test.ts` checks which tables are read, not what is written to shared ones.

Smallest sound fix: store in the shared row only what is not user-derived (status, method,
symbol, provider hints, a pass/fail flag). Return the cross-check figures in the response of the
request that ran it (the route and the script already do), and drop the ledger-activity dates
and trade currencies from `candidates[].detail`. Start the cross-check's FX fetch at the
instrument's `neededFrom`. Add a test that resolves with a provider that returns bars, then
asserts the shared row holds no ratio and no date other than `neededFrom`.

### 2. Catalogue rows carry exact timestamps, so "day-granular creation dates" hide nothing

Severity: **fix before public sign-up** (cheap; the documented mitigation does not work).
Confirmed (read).

Where: `prisma/schema.prisma:171` (`Instrument.updatedAt @updatedAt`), `:460` and `:467`
(`InstrumentMarketLink.checkedAt`, `updatedAt`), `:134` (`Institution.createdAt`), `:385-386`
(`MarketSymbol.createdAt`, `updatedAt`), `:512` (`MarketDataFetch.startedAt`);
`src/lib/ledger/instruments.ts:276`; `src/lib/ledger/institutions.ts:19`.

`Instrument.createdAt` is a date, but Prisma sets `updatedAt` to the insertion instant on
create, on the same row. A catalogue row first created by a user's import therefore carries the
millisecond of that import, next to that user's plaintext `Transaction.createdAt` and
`ImportBatch.committedAt`. The privacy model's "Catalogue timing" leak is described as a
few-users coincidence blunted by day granularity; as built it is an exact join at any number of
users, for every instrument a user was first to import. The same holds for the market link's
`checkedAt`, for the first listing row, and for `Institution`: an import upserts an institution
from the form's `institutionSlug`, so a user-typed slug lands in a shared plaintext table with
an exact creation time, although the privacy model lists an account's institution as private.

Why the tests miss it: the at-rest test checks that instrument canaries appear only in shared
tables; timestamps are not canaries.

Smallest sound fix: drop `updatedAt` from `Instrument` and `InstrumentMarketLink` (or truncate
to the day in code), make `Institution.createdAt` a date, store `checkedAt` as a date, and
record in the privacy model that fetch-audit times and listing times remain exact.

### 3. A recovery code that was not saved can never be replaced

Severity: **fix before public sign-up**. Confirmed (read).

Where: `src/lib/security/accounts.ts:209-228` (`recoverAccount`), `:70-88`
(`createUserWithKeys`); `src/app/api/auth/signup/route.ts:34`,
`src/app/api/auth/recover/route.ts:30`; `src/components/auth/SignUpForm.tsx:11-30`,
`RecoverForm.tsx:11-30`. There is no route under `src/app/api/auth/` that issues a code to a
signed-in user.

The code exists once, in one response body, and then in React state. If the response is lost
after the row is written (a dropped connection, a closed tab, a reload) the user has an account
whose recovery wrapping nobody can open. In the recovery flow it is worse: the update has
already replaced the old code, so the old one is dead and the new one was never seen. The user
still knows their password, but nothing lets them get a working code while signed in, and the
first forgotten password then loses the data for good.

Smallest sound fix: an authenticated "issue a new recovery code" operation that re-checks the
current password (same throttle lane as password change), re-wraps the data key under a new
code with a conditional update on the old `recoveryWrappedDataKey`, and returns the code once;
surface it in Settings. Optionally make sign-up's confirmation step ask the user to type part of
the code back.

### 4. Any signed-in user can decide how a shared instrument is named and priced for everyone

Severity: **fix before public sign-up**. Suspected (read, not executed).

Where: `src/lib/ledger/instruments.ts:130-215` and `:276-290`;
`src/lib/market-data/resolution.ts:184-203` (`candidateSymbols`: the catalogue row's own symbol
is the first candidate) and `:408-451` (the cross-check uses the resolving user's trades).

Instruments are matched across users by ISIN, CUSIP, or FIGI. The first user to import an
identifier creates the shared catalogue row with the name and symbol their file gave, and the
market link is resolved from that symbol and accepted when it agrees with that same user's
trade prices. A user who uploads a file pairing a real ISIN with another listing's ticker and
prices near that listing's closes gets the link `RESOLVED`. Every later user whose statement
carries that ISIN is attached to the same row and valued with the wrong listing's closes,
labelled as market-priced. No database access is needed.

Smallest sound fix before sign-up opens: when a user's own priced trades exist for an instrument
whose link they did not resolve, run the cross-check against their trades too, in their
request, and treat a failure as an estimate for that user (a valuation issue), not as a market
price. Prefer identifier-based candidates (OpenFIGI by ISIN or FIGI) over a file-supplied symbol
when a strong identifier exists.

### 5. The auth routes need a platform rate limit, and scrypt needs a concurrency cap

Severity: **fix before public sign-up** (WP4 already flagged the rate limit). Confirmed (read).

Where: `src/lib/security/ceremony.ts:192-197`, `src/lib/security/accounts.ts:117-147`,
`src/lib/vault/crypto.ts:310-323`.

Each sign-in for an unknown address, each sign-in for a known address from a browser not yet
blocked, and each open-mode sign-up runs one scrypt at 128 MiB on Node's worker pool. The pool
has four threads by default and also serves DNS lookups and file reads, so a few dozen
concurrent sign-in requests queue every other pool user in that instance, database connections
included. Ranked by what an anonymous caller can cost the service:

1. `POST /api/auth/login`: per-address and global limits. Also cap concurrent derivations in
   process (a small semaphore that answers 429 when full), so a flood fails fast.
2. `POST /api/auth/signup` in open mode: one scrypt, one key pair, and one permanent row per
   call. In invite mode a wrong code is refused before any key work, so the invite code is the
   limit; treat a leaked code as open mode.
3. `POST /api/auth/recover`: cheap per call (a lookup, HKDF, one AES-GCM open); limit per
   address so it is not a free database-read amplifier.
4. `GET /api/health`: an unauthenticated database round trip with no error handling.
5. Signed-in but heavy: `GET /api/export`, `POST /api/analytics/recompute`,
   `POST /api/imports/preview` (no size check of its own), and `POST /api/market-data/prepare`
   (makes provider requests from the deployment's address on a user's demand). Limit per user.

What an attacker learns: the sixth wrong guess at an address answers 429 only if the account
exists (accepted in `throttle.ts`); sign-up says an address is taken, but only past the gate;
recovery answers an unknown address and a wrong code identically. An attacker who knows an
address can keep its unknown-browser lane blocked with one request per 15 minutes; the owner
then needs a browser that signed in since the last password change, or the recovery code.

### 6. A log field whose key ends in `Id` accepts any short string, including a sealed field

Severity: **improvement** (no current call site leaks). Confirmed (run).

Where: `src/lib/log.ts:223`, `:233-234`, `:253`, `:259-271`; `:161-165` (`errorCode`);
`:152-159` (`errorClass`).

The logger's promise is that a value cannot be logged by accident. For id keys both the type
(`string`) and the run-time pattern (`[A-Za-z0-9_-]{1,64}`) accept ordinary data. A probe wrote
`externalId` (a sealed transaction field whose name ends in `Id`), an ISIN under
`instrumentId`, a date, and a digit string, and all were emitted unchanged. `safeError` likewise
passes through an error's `code` (any string of `[A-Za-z0-9_.-]{1,40}` or any integer) and its
`name` (any identifier): an error object carrying a value there would log it. A catalogue
instrument id logged next to a `userId` also names a holding (see finding 12).

Why the tests miss it: the log canary sees only the calls that exist and are driven with
canaries; a new `log.event("import.row", { externalId })` compiles, passes lint, and is caught
only if that exact path runs in the canary test.

Smallest sound fix: an allow-list of id keys (`userId`, `runId`, `batchId`, `accountId`,
`buildId`, `rawPayloadId`) with values that must be shaped like the ids the system makes (UUID
or cuid); accept an error `code` only in known shapes (Prisma `P\d{4}`, Node `E[A-Z0-9_]+`,
five-character SQLSTATE, the project's upper-snake codes). Add `instrumentId` to neither list.

### 7. The console guard does not cover `console.dir` and `console.dirxml`, and two platform behaviours are unverified

Severity: **fix before public sign-up** (the verification); the code change is an improvement.
Confirmed (run) for the bypass; the rest is read or unverified as marked.

Where: `src/lib/log.ts:389-424`.

- `console.dir(value)` and `console.dirxml(value)` wrote the value unredacted with the guard
  installed (probe against a `Console` instance). `table`, `assert`, `group`, `count`, and
  `timeEnd` route through the guarded methods in Node 24 and came out redacted.
- A module that captured `console.error` before `register()` ran keeps the original function.
- Direct `process.stdout.write` / `process.stderr.write` is not covered. In `next/dist/server`
  16.2.6 I found none outside the dev server, and no `console.dir` (read).
- Unhandled rejections and uncaught exceptions: under `next start` both handlers print through
  `console.error` (`router-server.js` around line 590, `process-error-handlers.js:60-88`), so the guard
  covers them (read). What the serverless runtime's own wrapper prints for them, and whether it
  prints anything before `register()` has run in a cold start, I could not check.
- Worker threads and the Edge runtime have their own console; the application uses neither
  (no `runtime = "edge"`, `proxy.ts` runs on Node in Next 16).
- Node's fatal-error printer writes natively; it is reached only if a handler is missing.

The log canary cannot see any of this: it replaces the console methods itself and calls route
handlers in-process.

Smallest sound fix: have the guard replace every function-valued property of the console (a
loop over the object, or a `Proxy`), not a fixed list. On the first preview deployment, with a
canary user: throw an error whose message holds a canary from a page and from a route, start a
promise that rejects with one and is never awaited, and read the platform's log for the canary.
Record the result in `docs/PLAN.md`. Also confirm there that a private page answers
`Cache-Control: private, no-store` through the platform's CDN.

### 8. The debug window is a plaintext column anyone with database write access can open

Severity: **improvement**, to be fixed before the first `log.debug` call is added.
Confirmed (read).

Where: `src/lib/security/session.ts:48`, `src/lib/security/accounts.ts:247-256`,
`prisma/schema.prisma:111`.

`debug` is true whenever `User.debugUntil` is in the future. Nothing binds that value to the
user and nothing caps it on read, so one `UPDATE` by the operator turns on unrestricted logging
for a user's next requests, indefinitely. Today this leaks nothing, because `src/` contains no
`log.debug` call (grep). The privacy model's "only when that user turns it on" is therefore a
rule about the application's own route, not a guarantee against the operator, who is in the
threat model.

Smallest sound fix: store with the window a keyed tag (HMAC under the user's index key over the
user id and the end time), verify it in `resolveSessionToken` where the keys are in hand, and
refuse a window that ends more than 120 minutes ahead.

### 9. A session cookie holds the data key for good; "live cookie" understates it

Severity: **improvement**, with a correction to the privacy model now. Confirmed (read).

Where: `src/lib/security/session-token.ts:95-110`, `src/lib/security/session.ts:38-52`,
`src/lib/security/accounts.ts:167-192` and `:235-238`.

Expiry and the session epoch are checks the server makes; the data key never changes. So any
cookie ever issued for a user, including one that expired or was ended by sign-out everywhere,
a password change, or recovery, yields the data key to someone who also holds `AUTH_SECRET`,
and with the database that decrypts everything the user stores afterwards too. In the same way,
an old copy of the `User` row (a backup) with the password or recovery code of that time opens
the key that protects today's data: changing a compromised password does not shut out someone
who already has an older copy of the row. With `AUTH_SECRET` and one captured cookie an
attacker can also re-issue themselves a fresh cookie until the epoch next changes.

Confirmed as claimed: `AUTH_SECRET` alone signs nobody in, because every request must unwrap the
user's private key with a subkey of the cookie's data key (`session.ts:46`,
`ceremony.ts:236-246`). What `AUTH_SECRET` alone does give: known-device cookies for any user id
(a second throttle lane, and the ability to block that lane), and the data key out of any cookie
the holder captures. With database write access as well, an attacker can replace a user's
`wrappedPrivateKey` and sign in as them without being able to read anything, locking the real
user out.

Smallest sound fix later: put a random session key in the cookie and keep the data key wrapped
under it in a session row; deleting the row (sign-out, epoch bump, expiry sweep) then destroys
the capability, and plain sign-out becomes real. Rotating the data key at recovery is the
complete answer to an old backup and costs a re-encryption.

### 10. What database write access can change without detection, beyond deletion and rollback

Severity: **improvement**. Confirmed (read).

- **Same-instant ledger order.** The ledger is read in order of trade date, `createdAt`, id
  (`src/lib/vault/repos/transactions.ts:280-289`). `createdAt` is plaintext and not copied into
  the payload. Rows of one statement often share a trade instant, so swapping two rows'
  `createdAt` puts a sale before the purchase it followed, which changes average cost and
  realised gain and can raise an oversold issue. Fix: order on trade date then id (the id is
  bound by the additional authenticated data and is monotonic), or set `createdAt` in code and
  keep an authenticated copy.
- **A stale valuation shown as current.** `inputsHash` is a plaintext column and is not in the
  sealed `meta` (`src/lib/vault/repos/valuation-snapshots.ts:92-111`, `:166-195`). Restoring an
  older build's four sealed columns and build id while leaving the current `inputsHash` makes
  pages show old figures with no stale marker. Fix: copy `inputsHash` into `meta` and compare it
  on read.
- **Everything shared.** Closes, FX rates, splits, market links, instrument names, and
  institutions are plaintext and unauthenticated, and every valuation figure depends on them.
  `User.baseCurrency`, the time zone, and the default benchmark are the same. This is inherent;
  the privacy model's "Integrity" section should say so.
- **The account row.** `role` (a writer makes themselves `ADMIN`), `sessionEpoch` (lowering it
  revives cookies ended by sign-out everywhere), the throttle counters, and `publicKey`. The
  public key matters once the inbox is built: a writer who swaps it reads future deposits. Fix
  when built: at sign-in, compare the stored public key with the one derived from the unwrapped
  private key and refuse to ingest on a mismatch; note that depositors still cannot tell.
- **Smaller ones.** `Transaction.importBatchId` and `rawPayloadId`, `ImportRow.transactionId`,
  `ImportBatch.status` and counts, `RawPayload.replayStatus`, `Account.isActive`, and the
  `createdAt` tie-break among evidence sets and reconciliation runs. None changes a ledger
  figure; they change what a rollback deletes or refuses, which evidence wins a tie, and what
  the Imports page shows. A flag flipped on a row that a query filters on in the database hides
  the row, which is a deletion the model already admits.

### 11. The export is a cookie-authorised GET that any site can trigger, and no security headers are set

Severity: **improvement**. Confirmed (read).

Where: `src/app/api/export/route.ts:6-16`, `src/lib/security/config.ts:66-68`,
`next.config.mjs` (no `headers()`).

`SameSite=Lax` sends the session cookie on a top-level navigation, and the export answers a GET
with an attachment. A link or redirect on any site therefore makes a signed-in user's browser
save their whole decrypted portfolio to the downloads folder unasked. The other site cannot
read it. Separately, the application sets no Content-Security-Policy, `X-Content-Type-Options`,
`frame-ancestors`, or `Referrer-Policy`; I found no injection sink (no
`dangerouslySetInnerHTML`), so this is depth, not a hole.

Smallest sound fix: refuse the export unless `Sec-Fetch-Site` is `same-origin` (or make it a
POST, which the Origin check then covers), and add the four headers in `next.config.mjs`.

### 12. Catalogue instrument ids appear in URLs

Severity: **improvement**, with a correction to the privacy model. Confirmed (read).

Where: `src/app/holdings/[instrumentId]/page.tsx`, `src/app/transactions/page.tsx:13-22`
(`?instrumentId=`), `src/app/api/analytics/classifications/[instrumentId]/route.ts`.

Rule 3 says ids are fine in a URL. A catalogue instrument id resolves to a name through the
shared catalogue, so a request path in the hosting platform's access log says that this client
holds that instrument. Account ids and batch ids are random and resolve to nothing.

Smallest sound fix: address a holding in URLs by the user's instrument blind index (already
per-user and unlinkable) and resolve it in the request; or record the leak.

### 13. The two fast paths are exact for everything the system writes; they differ on input only a key holder could craft

Severity: **improvement** (hardening). Confirmed (run).

- **Transaction payload check** (`src/lib/vault/repos/transactions.ts:69-96`,
  `src/lib/vault/repos/json.ts:23-45`). Field by field it accepts only what the schema accepts,
  and where it is stricter (class instances inside `metadata`, depth over 64) the value goes to
  the schema as before. A differential probe of 60,000 mutated payloads found no value the check
  accepted that the schema rejected or changed. One difference exists: a `__proto__` key inside
  `metadata` is kept by the check and dropped by zod. No writer can produce it, because `encode`
  validates through the schema first and so drops the key before sealing.
- **`ExactSum`** (`src/lib/valuation/snapshot.ts:343-446`). The two-double representation stays
  inside exact integer range (the whole part is checked against 10^14 after each term of at most
  14 digits, the fraction against 10^15), and it switches to `BigInt` beyond. 400 random sums of
  up to 400 terms, with whole parts of 1 to 24 digits and both signs, equalled the `Decimal` sum
  exactly. On malformed text the two modes disagree: `""` and `"-"` count as zero; once in
  `BigInt` mode `"+1"`, `" 1"`, `"1."`, and `"0x10"` (read as hexadecimal) are accepted where the
  fast mode throws. The encoder writes only `toFixed()` text and the blobs are authenticated, so
  this is unreachable without the user's key.

Smallest sound fix: have `scaledOf` and the fast loop accept exactly `-?\d+(\.\d{1,12})?`, and
have `isPlainJson` refuse an own `__proto__` key.

## Checked and found sound

Key handling (confirmed by reading; the regression vectors and RFC vectors pass):

- No key or key-derived secret is stored, logged, or returned other than the wrapped forms on
  `User`, the encrypted session cookie, and the recovery code in one response body.
  `VaultCryptoError` and `CodecError` carry fixed messages; `VaultIntegrityError` names a table,
  field, and row id. Data-key buffers are zeroed after use; derived subkeys, `KeyObject`s, and
  password strings are left to the garbage collector, which is the practical limit in Node.
- scrypt N=2^17, r=8, p=1 with a 16-byte random salt and a 64-byte output; the verifier half is
  stored only as SHA-256 and the wrapping half never. The stored hash gives an attacker one
  scrypt per guess, the same oracle the wrapped data key gives, and nothing about the other half
  (the halves are separate PBKDF2 blocks). Stored parameters are range-checked before use; a
  database writer cannot weaken them to any effect, only slow a sign-in.
- HKDF labels are distinct per purpose; nonces are 96 random bits per message; a recovery code
  is 160 random bits through HKDF with a per-user salt, never stored, and its wrong-code path is
  cheap enough to need no throttle.
- The context keeps keys in private fields, is frozen, and does not serialise or inspect to key
  bytes. Nothing holds it in module state. The module-level `WeakMap`s in
  `src/lib/analytics/services/load.ts:507-537` are keyed by per-request objects and die with
  them; React's `cache` is per render.

Binding:

- Additional authenticated data is built only in `src/lib/vault/rows.ts` (grep: no other caller
  of `payloadAad`, `seal`, or `open` in `src/` or `scripts/`). Wrapped keys are bound to purpose
  and user id.
- Row ids come from `newRowId()`, `randomUUID()` (users, builds), or an existing row's own id on
  an update. No route takes a row id for a new row from a client; `insertSnapshotSet`'s `id`
  option has no production caller.
- A valuation build's four sealed columns are bound to its build id. An import row has no user
  column and is bound to the batch owner's id, with the batch id as an authenticated copy.

Sessions and cross-site requests:

- The cookie is `HttpOnly`, `SameSite=Lax`, seven days, and in production `Secure` with the
  `__Host-` prefix and no domain; the known-device cookie is `__Secure-`, path `/api/auth`.
- The role is taken from the row. A cookie for one user cannot be used for another (the key
  proof is bound to the user id). Sign-out everywhere, password change, and recovery end older
  cookies through the epoch.
- Every state-changing route is under `/api/` and the proxy's matcher covers `/api/:path*`;
  a missing or foreign `Origin` is refused. There are no server actions (the
  `serverActions.bodySizeLimit` setting in `next.config.mjs` is unused). No GET changes a user's
  state; the cron GET changes shared data and is bearer-authorised, not cookie-authorised.

Recovery and password change:

- Both keep the data key, replace the wrapped keys and bump the epoch in one conditional
  `UPDATE`, so there is no moment when an old wrapped key and a new one are both live and no
  partial state after a failure. The sign-in re-wrap is conditional on the verifier it read.

Leaks:

- Every log call in `src/` (44 call sites) passes literals, ids the system made, counts, durations,
  and `safeError`. Prisma's error log is an event with no message. Error responses of 500 and
  above carry a fixed message; a 4xx message goes only to the user whose request it was.
- Every API response sets `private, no-store`; every page that reads private rows is
  `force-dynamic` or reads cookies. No route or page uses the data cache, `revalidate`, or
  `"use cache"`.
- Outbound requests are made only by the market-data providers and carry tickers, identifiers,
  currency codes, and date ranges (but see finding 1 for one unrounded date).
- Scripts unlock only through `unlockScriptVault()`; there is no bypass. They print decrypted
  values to the operator's terminal, which is their purpose.
- `safeError`'s stack parsing skips a multi-line message correctly on Node 24, including for
  classes that set `name` after `super()` (run).

## Gaps in the guardrail tests

| Test | A regression it catches | A regression it misses |
|---|---|---|
| Field manifest (`manifest.test.ts`) | A new column or table with no classification; a `Decimal` or `Json` column classed as metadata; a private model with no sealed column; a sealed model missing from the lint list | A new `String` or `Int` column holding a private value, classed `metadata` with any non-empty reason; a new field or JSON key on a shared model that holds user-derived data (finding 1 passes it today) |
| At-rest canary (`vault-at-rest.test.ts`) | A sealed field written in plaintext or left in a JSON column, in any table | A value derived from private data (a ratio, a count, a date range, a timestamp); a new private field its fixture does not fill; anything written only when market data is on |
| Integrity (`vault-integrity.test.ts`) | Dropping a copy check or an index check; binding to the wrong row, column, or user | A plaintext column that never had a copy (`createdAt`, `inputsHash`, the links); a new repository added without tamper cases, since nothing ties the cases to the manifest |
| Repositories (`vault-repositories.test.ts`) | A codec or `storedNumeric` change that alters a stored value | Nothing about confidentiality; not its job |
| Log canary (`log-canary.test.ts`) | A raw error printed by a page or route; a canary in a log field or provider URL; a route file or page with no step; a response without `private, no-store` | A log call on a path it does not drive, or with a value that is not a literal canary; `console.dir`; a handler exported as `export const GET =` or re-exported (the discovery regex wants `export function`); server actions and scripts; resolution's success path (its provider always answers "not found"); requests while the debug window is open; the real Next.js request path and the platform's own logging |
| Auth (`tests/integration/auth.test.ts`) | Epoch, forged or foreign cookie, throttle races, recovery rotating the code | A lost response after recovery (finding 3); the cookie outliving its epoch for someone holding `AUTH_SECRET` (finding 9) |
| Crypto vectors (`crypto.test.ts`) | Any change to a stored format, label, or parameter default | A caller that binds the right format to the wrong context (covered instead by the integrity test) |

Forced through the guardrails today: a new table (manifest), a new column (manifest, but only as
a conscious choice, not a correct one), a new route file or page (log canary). Not forced: a new
log call, a new exported handler in an unusual form, a new script, a new field on a shared
model.

Additions worth making: a manifest rule that a shared model's `Json` and free-text fields each
name their source (provider, operator, or derived from a user) and that none is derived from a
user; an at-rest run with market data on and a provider that returns bars; tamper cases
generated from the manifest's "authenticated copies" lists; route discovery by importing each
route module and reading its exports.

## Corrections needed in `docs/PRIVACY_MODEL.md`

1. **"The promise", third bullet, and "Session", last bullet.** Replace "a live session cookie"
   with: any session cookie ever issued for the user, expired or revoked, together with
   `AUTH_SECRET`. Add that the data key never rotates, so a password change, recovery, or
   sign-out everywhere does not shut out someone who already holds an older copy of the user row
   with its then-valid password or recovery code, or an old cookie with `AUTH_SECRET`.
2. **"Keys".** State that a recovery code is shown once and, as built, cannot be reissued while
   signed in (until finding 3 is fixed).
3. **"Three classes of data", shared reference data.** Market links are listed as shared without
   saying that they hold figures derived from the resolving user's trades (finding 1), and
   institutions are listed as shared while an account's institution is listed as private: an
   import creates the shared institution row from a user-supplied slug.
4. **"Integrity".** Add what is not protected: shared reference data and user preferences (every
   valuation figure depends on them), the order of same-instant transactions, the valuation's
   staleness marker, and the account row's role, epoch, and public key (finding 10).
5. **"Known residual leaks".** "Catalogue timing" says catalogue rows carry day-granular creation
   dates; they also carry exact `updatedAt` and `checkedAt` times (finding 2). "History depth"
   says the year only; a candidate detail stores first and last activity to the day, and one FX
   request starts a week before the first trade (finding 1). Add: catalogue instrument ids in
   URLs and so in the platform's access log (finding 12).
6. **"Rules for code" 3.** "Ids are fine" should exclude catalogue instrument ids, in URLs and
   in log fields.
7. **"Rules for code" 5 and "Guardrail tests", log canary.** "In production the console itself
   is guarded" should say which methods (finding 7), and that the canary test drives handlers
   in-process and does not cover the platform's own request handling or logging.
8. **"Debug mode".** "Only when that user turns it on" holds for the application's route; a
   database writer can set the column (finding 8). Also note that no detailed logging exists
   yet.
9. **"What it does not give".** Add that an operator can deny service or lock a user out by
   editing the user row, without reading anything.
