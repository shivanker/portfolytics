# Portfolytics

Portfolytics is a portfolio tracker built around one rule: the ledger is the accounting
truth. You upload statements and activity exports from your brokers; holdings, cash, growth,
money-weighted return (IRR), and diversification are all derived from the resulting ledger.
Broker-reported positions are kept only as evidence to reconcile against.

Your financial data is encrypted with a key derived from your password. The database holds
ciphertext; the operator cannot read it while you are signed out. See
[`docs/PRIVACY_MODEL.md`](docs/PRIVACY_MODEL.md) for exactly what that does and does not
promise.

## Status

Portfolytics is a personal project that one person built for their own accounts and runs for
themselves. It is multi-user (sign-up is by invite code on a deployment), but the importers
cover the brokers its author uses. An importer for another broker, or a fix for a statement
layout an existing one refuses, is a welcome contribution:
[`CONTRIBUTING.md`](CONTRIBUTING.md) says how, with synthetic data only.

What works today:

- Statement upload in the app for Trading 212, Interactive Brokers, and a generic CSV, each
  checked against what the file itself states.
- Command-line importers for sources that need a profile written once: Charles Schwab,
  Hargreaves Lansdown, Aviva workplace pensions, and Snowball Analytics exports.
- Overview, Performance (money-weighted and time-weighted return, benchmark), Diversification,
  and Holdings pages; a transactions register; reconciliation against broker positions and
  cash; and review of transfers between your own accounts, so money moved from one account to
  another is not counted as money in and out.
- Per-user encryption at rest, sessions, recovery codes, and an export of everything you own.

[`docs/PLAN.md`](docs/PLAN.md) lists the work packages, their state, and the known limits;
[`docs/reviews/`](docs/reviews) has the security reviews. Fund and ETF look-through is not
built. There is no live broker connection: every holding comes from a file you upload (today's
prices may be live quotes from the market-data provider).

## Supported sources

| Source | How | Guide |
|---|---|---|
| Trading 212 history export (CSV) | Imports page, or `scripts/import-statement.ts` | the Imports page |
| Interactive Brokers activity statement (CSV) | Imports page, or `scripts/import-statement.ts` | [`interactive-brokers.md`](docs/importers/interactive-brokers.md) |
| Any transactions CSV with date, action, and amount columns | Imports page | the Imports page |
| Charles Schwab brokerage and Equity Award Center exports | `scripts/import-schwab.ts` | [`schwab.md`](docs/importers/schwab.md) |
| Hargreaves Lansdown transaction history | `scripts/import-hargreaves.ts` | [`hargreaves-lansdown.md`](docs/importers/hargreaves-lansdown.md) |
| Aviva workplace pension yearly statements (PDF) | `scripts/import-aviva-statements.ts` | [`aviva-pension.md`](docs/importers/aviva-pension.md) |
| Aviva trade confirmations (PDF) or a transcribed history | `scripts/import-aviva-contract-notes.ts` | [`aviva-trade-confirmations.md`](docs/importers/aviva-trade-confirmations.md) |
| Snowball Analytics export, for an account with no better source | `scripts/import-snowball.ts` | [`snowball.md`](docs/importers/snowball.md) |
| A broker's positions and cash on a date, as evidence | `scripts/record-broker-snapshot.ts` | [`broker-snapshot-file.md`](docs/importers/broker-snapshot-file.md) |
| Manual corrections (a split, a transfer in kind) | `scripts/import-corrections.ts` | the script's header |

Every importer checks first and writes only with `--commit`, stores the exact file before any
ledger row, and is safe to run again with a newer file. None of them repairs a row to make it
importable.

## Deploying

[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) is the runbook: creating the Vercel project and the
Neon database, every environment variable, the first user, the checks to run on the first
deployment, backups, secret rotation, and rollback. In short:

- Vercel builds with `npm run vercel-build`, which applies migrations over Neon's direct
  connection only to a database it can identify: production only when the database is
  `PRODUCTION_DATABASE_HOST`, and a preview never on the production database.
- The application connects through Neon's pooled connection.
- A cron calls `/api/cron/market-data` once a day; opening an analytics page also tops up the
  newest closes of that user's listings (at most once an hour per listing) and rebuilds the
  valuation if they changed it.
- A production server refuses to start while a secret is missing or still a placeholder.

## Importing statements

The Imports page takes a Trading 212 history export, an Interactive Brokers activity statement
(CSV), or any transactions CSV with date, action, and amount columns, and explains per broker
which file to download. The browser compresses the file (at most 16 MB, 4 MB compressed, and
200,000 lines); the preview shows the rows that are new, already imported, conflicting, or held
out with their reasons, and, for a statement that states its ending cash and positions, whether
its rows reproduce them. Nothing is repaired to make it importable: a row whose sign contradicts
its action, whose amount currency cannot be told, or whose cells do not line up with the header
is held out with the reason, and a file with month-first slash dates is refused. An Interactive
Brokers statement's times are read in US Eastern unless you choose its zone on the form. A statement whose rows do not reproduce its own totals is committed only after
you confirm. A statement's ending positions and cash are stored with the import and used by
Reconciliation. Rolling back an import removes exactly its rows and evidence; discarding a
preview that was never committed deletes it and its uploaded file, and the Imports page lists
every such preview and every upload that was never imported (with a delete). Each account may
keep 512 MB of uploads and 25 uncommitted previews.

The command-line importers in the table above run on the host against the database in
`DATABASE_URL` and unlock your vault with your password. `npx tsx scripts/import-statement.ts`
runs files of an in-app format through the same preview, self-check, and commit as the Imports
page, and `npx tsx scripts/check-ibkr-statement.ts --file <csv>` checks Interactive Brokers
statements offline, each against itself and several as a chain (`--time-zone <zone>` for a
statement not in US Eastern). After loading accounts that send money to each other, review the
suggested transfers on the Reconciliation page, or with `npx tsx scripts/transfer-links.ts`.

## Stack

- Next.js App Router and TypeScript
- Postgres with Prisma
- Decimal.js / Prisma Decimal for money, quantities, prices, fees, and FX
- Daily prices from Yahoo Finance, FX from Frankfurter (ECB), identifier lookups from OpenFIGI

## Local development

Docker Compose runs only the databases, both bound to `127.0.0.1`. Always pass the project
name, so nothing collides with another local stack:

```bash
docker compose -p portfolytics up -d --wait postgres        # development, port 5442
cp .env.example .env                                        # placeholders; replace the secrets
npm ci
npx prisma migrate deploy
npm run db:seed                                             # refresh institution names
npm run dev                                                 # http://127.0.0.1:3101
```

The institution catalogue is inserted by a migration (`npm run db:seed` refreshes its names);
an import never adds an institution. Create the first user with
`npx tsx scripts/bootstrap-user.ts --email <email>`; it asks for a password and prints the
recovery code once. Market data is fetched only with `MARKET_DATA_ENABLED=true`. A database
created before the migrations were squashed into one `init` (WP7) does not match the new
history: reset it (`npx prisma migrate reset`) and re-create its user.

Operations scripts run on the host with `DATABASE_URL` and `DIRECT_DATABASE_URL` pointing at
the database to use, for example `npx tsx scripts/valuation.ts verify --user <email>` or
`npx tsx scripts/market-data.ts status`. Each script's header comment lists its commands. A
script that reads or writes a user's ledger unlocks that user's vault with their password
(`PORTFOLYTICS_PASSWORD` or a hidden prompt), or with `--recovery-code` their recovery code
(`PORTFOLYTICS_RECOVERY_CODE` or a prompt); there is no operator bypass.

Everything a user owns is encrypted at rest: accounts, raw payloads, import batches and rows,
transactions, broker evidence, reconciliation runs, classification overrides, and the valuation
snapshot. The migrations that encrypted them refuse to run over plaintext rows, so a development
database created before them has to be reset (`npx prisma migrate reset`) and its user
re-created with `scripts/bootstrap-user.ts`. A signed-in user can download everything they own,
decrypted, from Settings (`GET /api/export`, answered only to a same-origin request, streamed so
it has no size limit).

Signing in creates a session row that holds the data key wrapped under a random key only the
session cookie carries; signing out deletes the row, so the cookie opens nothing afterwards.
Settings can issue a new recovery code after the password is re-entered. URLs name an
instrument by the user's own instrument token, never its catalogue id.

The market-data cron route can be exercised locally with
`curl -H "Authorization: Bearer $CRON_SECRET" http://127.0.0.1:3101/api/cron/market-data`. It
refreshes shared market data only, and deletes expired session rows. Finding a new instrument's listing needs a user's trades, so
it happens in that user's request after an import (the import form drives
`POST /api/market-data/prepare`), or with `npx tsx scripts/market-data.ts resolve --user <email>`.
Opening an analytics page signed in posts `POST /api/market-data/refresh`, which appends the
closes of sessions finished since each listing's stored history (twenty listings per provider
request, never rewriting a stored close), fills FX, and drives `prepare` when instruments still
have no listing; the evidence strip reads "Prices at <date> · updating" meanwhile. The same
requests store each listing's latest trade and each needed currency's live rate against the euro
(WP31), which today's figures use until the day's closes and ECB rates arrive; earlier days never
use them. A tab sends it on its own at most every 10 minutes (`{"trigger":"open"}`), and the
evidence strip's Refresh sends `{"trigger":"manual"}`. A listing is asked for at most every
5 minutes on page open and every minute on Refresh (per-listing fallback fetches and FX at most
once an hour), so to see it again locally, wait out the gap or clear `MarketSymbol.lastTopUpAt`
and `LiveFxRate.fetchedAt` in the development database.

Model-suggested listings are optional and off by default. With `ANTHROPIC_API_KEY` set (and
`MARKET_DATA_ENABLED=true`), an instrument whose providers give no listing that passes the
user's trade prices can ask Claude Haiku for up to three candidate listings
(`POST /api/listings/suggest`, from the Listings review page). A suggestion is only ever a
candidate: it is fetched and checked against the user's trades like any other, and nothing is
used that does not pass. The request carries one instrument's shared catalogue facts (its name,
ticker, ISIN, currency, exchange code, asset type, and the catalogue brokers that name it),
never a user's accounts, amounts, dates, or identity. Answers are cached for every user for 30
days (a failure for one day), so an instrument is asked about once while its answer is fresh.
The app itself sets no limit on requests per day: give the deployment a key of its own with a
spend limit set in the Anthropic Console. The key is sent as a request header only and never
logged or stored. Leave the key unset to turn the feature off.

## Checks

```bash
npm ci
npm run prisma:generate
npm run typecheck
npm test
npm run lint
npm run build      # needs no secrets; a production server (next start) refuses to start without them
```

The Postgres integration suite runs from the host and brings its own database server:

```bash
npm run test:integration                                    # starts a throwaway Postgres, runs vitest, removes it
npm run test:integration -- tests/integration/auth.test.ts  # one file
```

With no `TEST_DATABASE_URL`, `npm run test:integration` starts a throwaway Postgres in docker
(data in memory, on a free local port) and removes it when the run ends, however it ends, so
nothing is left running. Each run migrates a fresh template database and gives every test file
its own copy, runs several files at once (`INTEGRATION_WORKERS`, 4 by default), keeps market
data disabled, and passes extra arguments to vitest. To use a server that is already running,
set `TEST_DATABASE_URL` to an address naming a database called `portfolytics_test` (for example
`docker compose -p portfolytics up -d --wait postgres-test`, then
`postgresql://portfolytics:portfolytics@127.0.0.1:5443/portfolytics_test?schema=public`); the
run then makes its own databases beside that one and drops them when it ends.

## Contributing and security

[`CONTRIBUTING.md`](CONTRIBUTING.md) explains how to add a statement format and what a change
must keep. Report a vulnerability privately as [`SECURITY.md`](SECURITY.md) describes. Agents
and contributors: start with [`AGENTS.md`](AGENTS.md). The licence is MIT ([`LICENSE`](LICENSE)).
