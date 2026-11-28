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
- Stolen server secrets do not decrypt the database without a live session cookie or the
  user's password.

What it does not give:

- It is not zero-knowledge. Plaintext exists in server memory during a signed-in request,
  and the hosting platform terminates TLS. Tested rules (below) keep it out of logs, caches,
  and URLs; they are discipline, not mathematics.
- It does not stop whoever controls deployments from shipping code that captures data while
  a user is signed in. No web application can promise that.
- A user who loses both password and recovery code loses their data.

User-facing wording must match this: "encrypted with your key; we cannot read it while you
are signed out", never "we can never see your data".

## Keys

All primitives come from Node's `crypto`. No custom cryptography.

| Key | Made from | Stored | Used for |
|---|---|---|---|
| Password master (64 bytes) | scrypt(password, per-user salt), parameters stored per user | never | split into the two keys below |
| Auth verifier (first 32 bytes) | password master | SHA-256 of it, on `User` | checking the password at sign-in |
| Wrapping key (last 32 bytes) | password master | never | wrapping the data key |
| Data key (32 random bytes) | generated at sign-up | wrapped twice on `User`: under the wrapping key and under the recovery key | root of every per-user key |
| Recovery key | HKDF of a random recovery code shown once at sign-up | never (only the wrapped data key) | recovering after a forgotten password |
| Payload key, index key | HKDF-SHA256(data key, distinct labels) | never | AES-256-GCM payloads; HMAC-SHA256 blind indexes |
| User key pair (X25519) | generated at sign-up | public key in plaintext; private key wrapped under a data-key subkey | reserved: lets a future background job deposit data for a signed-out user (see "Future live connections") |

- A password change re-wraps the data key; no data is re-encrypted. It bumps the user's
  session epoch, which invalidates other sessions.
- Recovery uses the recovery code to unwrap the data key, sets a new password, and issues a
  new recovery code.

## Session

Sign-in verifies the password, unwraps the data key, and places it inside the session
cookie. The cookie is an encrypted token (JWE, `dir` + `A256GCM`, key derived from
`AUTH_SECRET`), `HttpOnly`, `Secure`, `SameSite=Lax`, seven days.

- Each request decrypts the cookie, checks the user and session epoch, derives the subkeys,
  and builds a request-scoped vault context. The context is passed explicitly; it is never
  stored in module state.
- Decrypting a user's data therefore needs the database plus either the password, or a live
  cookie together with `AUTH_SECRET`.

## Three classes of data

**Shared reference data** has no user id and is plaintext: institutions, the instrument
catalogue and its aliases, listings, daily closes, splits, FX rates, market links,
benchmarks, and the audit of market-data fetches.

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
cache, valuation issues, and classification overrides.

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
- Not detected: someone with write access to the database deleting rows or restoring an
  older version of a row. Uploaded files are kept, so a ledger can be rebuilt and compared,
  but nothing alerts on such a change today.

## Blind indexes

A blind index is `HMAC-SHA256(index key, domain label, value)`, stored in its own column.
It is stable for one user and different for every other user.

| Index | Value | Why the database needs it |
|---|---|---|
| Instrument reference | instrument id | filter, group, and join a user's rows by instrument |
| Import identity | the deterministic identity of an imported row | the unique constraint that makes re-imports idempotent |
| Account identity | institution and the account's durable key | one ledger account per real account |
| Content identity | hash of an uploaded file | noticing the same file uploaded twice |
| Valuation fingerprint | SHA-256 of a valuation's inputs (counts, timestamps, preferences) | telling a current valuation from a stale one, without storing a stable digest of the user's metadata |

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
  import reveals that the user holds that instrument. Catalogue rows carry day-granular
  creation dates and no user id to blunt this; it is not eliminated.
- **History depth.** Each market link records how far back prices are needed, rounded down
  to 1 January, which reveals the year someone first traded an instrument. The shared list of
  currencies that need exchange rates (`FxCurrencyNeed`) does the same for currencies.
- **Sizes and counts.** Ciphertext lengths, numbers of accounts, imports, and transactions.

## Rules for code

1. Private tables are read and written only through `src/lib/vault/`. Lint forbids direct
   Prisma access to them elsewhere.
2. No decrypted value and no key is ever stored in module-level state, a cross-request
   cache, the Next.js data cache, or a CDN-cacheable response. Private pages and routes are
   dynamic and send `Cache-Control: private, no-store`. Per-request memoisation only.
3. Nothing private appears in a URL path or query string. Ids are fine.
4. Outbound requests carry tickers, FIGI or ISIN identifiers, currency codes, and date
   ranges only.
5. Logging goes through `src/lib/log.ts`. `console.*` is forbidden elsewhere in `src/`.
   A production log line carries only an event name, ids, counts, durations, statuses, and
   an error's class, code, and stack location. Never a raw error object or message from an
   unknown error: Prisma, Decimal, and parser errors can embed values. In production the
   console itself is guarded at server start, so what Next.js or a library prints (an error
   that escaped a page, with its message) is reduced to the same redacted form.
6. Background jobs (cron) have no user key. They may touch shared reference data only.
   Anything that needs a user's data runs inside that user's request.
7. Operations scripts that touch user data unlock with the user's password or recovery code.
   There is no operator bypass.

## Debug mode

- In development and tests, verbose logging is unrestricted.
- In production, detailed logging exists only per user, for a limited time, and only when
  that user turns it on in Settings (default 30 minutes). There is no global production
  debug switch; a production build ignores one.
- The always-on diagnostics in rule 5 are meant to be enough to reproduce most problems with
  a user's own export.

## Guardrail tests

These are part of the design, not optional coverage:

- **Field manifest.** Every field of every Prisma model is classified as shared, metadata,
  index, or private. The test reads the schema and fails on an unclassified field.
- **At-rest canary.** The integration suite imports fixtures full of unique canary values,
  then dumps every column of every table and asserts that no private canary appears
  anywhere, and that instrument canaries appear only in shared catalogue tables.
- **Log canary.** The same run captures stdout, stderr, and outbound requests across every
  route, including forced failures, and asserts that no canary and no key bytes appear.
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
