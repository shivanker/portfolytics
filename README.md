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

The code was imported from a private self-hosted predecessor and is being re-architected for
Vercel and Neon: statement upload only, per-user encryption at rest, no background worker.
[`docs/PLAN.md`](docs/PLAN.md) lists the work packages and their state. Statement upload is
already the only data source, nothing runs in the background except a market-data cron, and
every table holding a user's data is encrypted at rest (WP5), statements are uploaded
through a format registry with each file's own self-check (WP6), and the security review's
findings are fixed (WP9: session rows, shared market data that holds nothing user-derived,
instrument tokens in URLs, a Content-Security-Policy, and more), and so are the second review
pass's (WP10: statement parsing that never guesses a sign, currency, date order, or time zone;
a bounded upload; a shared catalogue one user's file cannot block or rename; storage caps).
The Vercel and Neon
configuration is ready (WP7a); the deployment itself waits for the owner, who follows
[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md).

## Deploying

[`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) is the runbook: creating the Vercel project and the
Neon database, every environment variable, the first user, the checks to run on the first
deployment, backups, secret rotation, and rollback. In short:

- Vercel builds with `npm run vercel-build`, which applies migrations over Neon's direct
  connection only to a database it can identify: production only when the database is
  `PRODUCTION_DATABASE_HOST`, and a preview never on the production database.
- The application connects through Neon's pooled connection.
- A cron calls `/api/cron/market-data` once a day.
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

Snowball Analytics exports and correction files are imported with
`npx tsx scripts/import-snowball.ts` and `npx tsx scripts/import-corrections.ts` (each checks
first and applies with `--commit`); `npx tsx scripts/check-ibkr-statement.ts --file <csv>`
checks an Interactive Brokers statement offline (`--time-zone <zone>` for a statement not in US
Eastern).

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

## Checks

```bash
npm ci
npm run prisma:generate
npm run typecheck
npm test
npm run lint
npm run build      # needs no secrets; a production server (next start) refuses to start without them
```

The Postgres integration suite runs from the host against a throwaway database on tmpfs:

```bash
docker compose -p portfolytics up -d --wait postgres-test   # port 5443
npm run test:integration                                    # applies migrations, then runs vitest
docker compose -p portfolytics rm -sf postgres-test         # discard it (it starts empty next time)
```

`npm run test:integration` targets `127.0.0.1:5443/portfolytics_test` unless
`TEST_DATABASE_URL` says otherwise, refuses any database not named `portfolytics_test`, keeps
market data disabled, and passes extra arguments to vitest (for example one test file).

Agents and contributors: start with [`AGENTS.md`](AGENTS.md).
