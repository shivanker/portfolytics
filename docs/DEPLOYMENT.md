# Deployment Runbook: Vercel and Neon

**State: the configuration is ready; nothing is deployed.** This runbook is for the owner to
follow step by step. It assumes no prior context. Every name, URL, and secret below is a
placeholder in angle brackets (`<like-this>`): replace it with your own, and never commit the
real value.

How to read the labels:

- **[docs]**: checked against the platform's public documentation on 2026-11-28 (the page is
  linked). Platforms change; if the dashboard disagrees, the dashboard wins. Then correct this
  file.
- **[local]**: checked on a development machine. That covers `next start`, a local Postgres,
  and a local PgBouncer in Neon's pooling mode.
- **[first deploy]**: cannot be checked without deploying. Check it on the first deployment
  and record the result in `docs/PLAN.md` under WP7.

Contents:

1. Decide these first
2. Prerequisites
3. How the deployment works
4. Step by step: the first deployment
5. First-deployment checks
6. Rate limits on the Hobby plan
7. Backups and restore
8. Rotating `AUTH_SECRET` and `CRON_SECRET`
9. What to watch after launch
10. Rolling back a bad deploy
11. When a migration fails
12. Preview deployments and a Neon branch per preview
13. Reference: limits checked against the platform

---

## 1. Decide these first

These are the plan's open questions (`docs/PLAN.md` "Open questions for the owner"). Answer
them before step 4.

- **Sign-up mode.** `closed` (the default: only `scripts/bootstrap-user.ts` creates users),
  `invite` (a shared code), or `open`. The security review's verdict was that nothing blocks a
  private deployment. Before public sign-up, the platform rate limits in section 6 must be in
  place. On the Hobby plan only the sign-in routes can have one (section 6). The recommendation
  is therefore `closed` at launch.
- **Vercel's Hobby plan is for personal, non-commercial use** (Vercel's fair-use terms). If
  other people will use this, decide when it moves to Pro. Pro also lifts several limits below:
  more firewall rules, cron jobs more often than daily, longer logs, and rollback beyond the
  previous deployment.
- **Region.** One Vercel function region and one Neon region, beside each other (step 4.1).
  Choose the pair nearest to where you will use the app. A Neon project's region cannot be
  changed later [docs: https://neon.com/docs/introduction/regions].
- **Domain.** Either the `<project>.vercel.app` address Vercel gives the project, or your own
  domain (step 4.8).
- **How deployments reach Vercel.** Either push a Git repository connected to the project, or
  deploy with the Vercel CLI (`vercel deploy` for a preview, `vercel deploy --prod` for
  production), from your machine or from the repository's Deploy workflow ("Deploying from
  GitHub Actions" in section 3). Vercel connects a repository on a personal GitHub account only
  for that account's owner; when the Vercel account is someone else's, use the CLI or the
  workflow. Neon's automatic branch per preview is driven by Git branches
  [docs: https://neon.com/docs/guides/vercel-managed-integration]. With CLI deployments, use the
  manual preview database in section 12.

## 2. Prerequisites

- A Vercel account (Hobby is enough to start) and, if you deploy from Git, a private
  repository holding this code.
- On your machine: Node.js 24 with npm, git, and `openssl`. You also need `psql`, `pg_dump`, and
  `pg_restore` at the same major version as the Neon database or newer; the Neon console shows
  its Postgres version. Without a local install, run them from the official Docker image of
  that version, e.g. `docker run --rm -it postgres:<major> pg_dump ...`.
- A checkout of this repository with `npm ci` run in it, for the operations scripts
  (`scripts/bootstrap-user.ts` and the others).
- Optional: the Vercel CLI (`npm i -g vercel`), only if you deploy from your machine.

## 3. How the deployment works

```
browser ──HTTPS──▶ Vercel CDN ──▶ Vercel Functions (one region, Node.js, Fluid compute)
                                     │  every page and API route; the proxy (CSP, Origin)
                                     │
                                     ├─pooled connection (DATABASE_URL, host "-pooler")──▶ Neon Postgres
                                     └─outbound: Yahoo (prices), Frankfurter (FX), OpenFIGI (identifiers)

Vercel build ──direct connection (DIRECT_DATABASE_URL or DATABASE_URL_UNPOOLED)──▶ Neon: migrations only
Vercel cron, daily ──GET /api/cron/market-data (Bearer CRON_SECRET)──▶ shared market data only
```

There is no worker and no queue. Everything that touches a user's data runs inside that user's
own signed-in request. `docs/PRIVACY_MODEL.md` says what the hosting platform can and cannot
see. Plaintext exists only in function memory during a signed-in request, and the platform
terminates TLS.

### Database connections

- **The application uses the pooled connection** (`DATABASE_URL`, the Neon host whose first
  label ends in `-pooler`). Neon's pooler is PgBouncer in transaction mode, which supports
  protocol-level prepared statements, so Prisma needs no `pgbouncer=true`
  [docs: https://neon.com/docs/connect/connection-pooling]. Transaction mode does not support
  session `SET`, `LISTEN`, SQL-level `PREPARE`, or session advisory locks. The application uses
  none of them:
  - The serializable import commit, rollback, and discard are interactive transactions; the
    isolation level is set inside the transaction.
  - The account repository's `SELECT ... FOR UPDATE` locks rows inside a transaction.
  - The valuation build lease is one `INSERT ... ON CONFLICT ... RETURNING` statement, not a
    lock.
  - Raw queries are single statements.
  - The market-data transactions last up to 120 s in the cron and on the command line, and up
    to 30 s inside a user's request (`REQUEST_TRANSACTION_OPTIONS`); the pooler pins one server
    connection for that time, and its own limit applies only to waiting for a connection
    (`query_wait_timeout=120`).

  **[local]** The whole Postgres integration suite (312 tests, including the concurrent-commit
  tests) passes through PgBouncer 1.26 in transaction mode with Neon's published settings
  (`max_prepared_statements=1000`, `query_wait_timeout=120`). A local `next start` through that
  pooler completed sign-in, a 20,000-row upload and commit, recompute, the export, and the
  cron. **[first deploy]**: the same works against Neon itself.
- **Migrations use the direct connection**, because `prisma migrate deploy` takes a
  session-level advisory lock [docs:
  https://www.prisma.io/docs/orm/v6/prisma-migrate/workflows/development-and-production].
  `prisma/schema.prisma` names it `directUrl = env("DIRECT_DATABASE_URL")`. The Vercel build
  also accepts the Neon integration's name for it, `DATABASE_URL_UNPOOLED`.
- **Cold starts.** Neon's Free plan suspends the database after 5 minutes idle; the next query
  wakes it, "typically within a few hundred milliseconds" [docs: https://neon.com/pricing].
  Prisma's default connect timeout is 5 s. If the first request after a quiet spell fails with
  P1001, add `&connect_timeout=15` to `DATABASE_URL`. **[first deploy]**
- **The Prisma query engine for Vercel's runtime** (`rhel-openssl-3.0.x`, Amazon Linux 2023)
  is generated alongside the local one (`binaryTargets` in the schema). **[local]** The
  production build traces it into every function.

### Migrations on deploy

`vercel.json` sets the build command to `npm run vercel-build`, which runs:

1. `scripts/deploy-migrations.ts check`: decides, touches nothing, and fails the build at once
   if it is unsafe.
2. `npm run build` (`prisma generate && next build`).
3. `scripts/deploy-migrations.ts apply`: runs `prisma migrate deploy` only if the decision was
   to migrate, and only after the application built.

The decision (`decideMigration`, `src/lib/deploy/migration-gate.ts`):

| Build | Migrates when | Refuses (the build fails) when |
|---|---|---|
| Production (`VERCEL_ENV=production`) | the direct connection (`DIRECT_DATABASE_URL`, else `DATABASE_URL_UNPOOLED`) and `DATABASE_URL` are both the host `PRODUCTION_DATABASE_HOST` names | no direct connection; `PRODUCTION_DATABASE_HOST` unset; either URL names another host; the "direct" URL is a `-pooler` host |
| Preview and any other environment | it has its own database: `DATABASE_URL` and the direct connection name one host, and it is not the production host | either URL is the production host (pooled or direct form); `PRODUCTION_DATABASE_HOST` unset while a database is configured; only a pooled URL; the two URLs name different databases |
| Preview with no database variables at all | never (it skips) | not applicable |
| Outside Vercel | never (`npm run build` does not migrate) | not applicable |

Prisma's output in the build log has every host, user, password, and connection string
replaced by `[redacted]`. **[local]** Every row of this table is covered by unit tests. The
script was run against local databases for: a fresh preview database (migrated), a preview
pointed at the production host (refused), and an unreachable production host (failed,
redacted).

As defence in depth, a running preview whose `DATABASE_URL` is the production database
refuses to start (`src/lib/env.ts`).

**What happens when a migration fails.** `prisma migrate deploy` fails, the build fails, and
Vercel creates no deployment, so the current one keeps serving. On Postgres a failed migration
normally rolls back as a whole, and Prisma records it as failed. Every later deploy then stops
with P3009 until it is resolved (section 11).

**Rule for future migrations:** a migration runs before the new code is live, so for a short
time the old code runs on the new schema. It also runs if the deployment step after the build
fails. Make every migration backward compatible: add columns and tables, then remove them in a
later deployment ("expand, then contract").

**Before upgrading a database loaded by an earlier build: aliases with surrounding white space.**
The catalogue now looks identities up in their normalised form (trimmed text, upper-case ISIN,
CUSIP, and FIGI), so an alias an earlier build stored with surrounding white space is no longer
found, and the next import of that security would make a second instrument. Run this read-only
check against the production database before deploying:

```sql
SELECT id, "instrumentId", source, "aliasType", "aliasValue" FROM "InstrumentAlias" WHERE "aliasValue" ~ '^\s|\s$' OR ("aliasType" IN ('isin', 'cusip', 'figi') AND "aliasValue" <> upper("aliasValue"));
```

No rows: deploy. For each row it returns, look up the normalised value (trimmed, and upper-cased
for the three identifier types) under the same `source` and `aliasType`. If no row holds it,
update the alias to the normalised value. If a row of the same instrument holds it, delete the
padded row. If another instrument holds it, the catalogue already has that security twice: do not
deploy until the two are reconciled by hand (there is no merge tool), because the new build would
keep resolving to one of them. Do this in one transaction, with a backup taken first (section 7).

**Before upgrading: lines of one ISIN merged by an earlier build.** Until 2026-12-04 one ISIN
was one instrument, so two lines of a fund (a dollar line and a sterling line, or two contract
ids at Interactive Brokers) share one instrument in a database loaded before then. The new build
changes nothing by itself: the merged instrument still holds both lines' contract ids and
tickers, and each finds it. To find the merged instruments (read-only):

```sql
SELECT i.id, i.symbol, i.isin, i.currency, count(*) AS contract_ids
FROM "Instrument" i JOIN "InstrumentAlias" a ON a."instrumentId" = i.id
WHERE a."aliasType" = 'conid' GROUP BY i.id HAVING count(*) > 1;
```

A row is either two lines merged or one contract the broker renumbered in an identifier change
(the statement shows that as a corporate action); only the first needs anything. A line another
broker's file added without a contract id (a sterling line from one broker, a dollar line from
another) does not show here: look for an instrument whose canonical `symbol` aliases are two
different tickers. To split one, with a backup taken first (section 7):

1. Each user whose ledger names the instrument rolls back the batches that wrote its rows
   (`scripts/rollback-import-batch.ts`, or the Imports page), newest first. A batch is not
   rolled back while a later upload of the same file confirms its rows, or its statement
   evidence, as duplicates: roll that later batch back first. Check that no row of any user still names the instrument before the
   next step.
2. Delete the instrument's aliases other than `isin`, `cusip`, and `figi`. Its row, its ISIN,
   its currency, and its market link stay: it becomes the line its currency names. Read the
   market link first (`scripts/market-data.ts status`): it must be that line's listing, quoted
   in the instrument's currency. A link an admin set by hand (`MANUAL`) is never changed by
   resolution; if it names the other line's listing, link the instrument to its own listing
   again (`scripts/market-data.ts link`) after the reload. A `figi` or
   `cusip` names one listing: if it is the other line's (compare the listing it belongs to with
   the instrument's currency), delete it too and clear the instrument's own `figi` or `cusip`
   field, or the other line's rows will be refused as contradicting it.
3. The users load the same files again, oldest statement first. Rows of the line the
   instrument's currency names find it; the other line's rows make a new instrument with the
   same ISIN.
4. Run `scripts/market-data.ts resolve` and `refresh`, then rebuild the valuation, so the new
   line gets its own listing.
5. Check the result: each line's `currency`, its market link's listing and quote currency
   (`scripts/market-data.ts status`), and each user's units per line against the broker's
   statement.

Do one step at a time and read its result before the next; a rollback that was refused must not
be followed by the alias deletion. Transfer links survive (they name rows by account and import
identity). Shared-ticker markers written by an earlier build need nothing: they are read as
before, and new ones are written per instrument.

**Before upgrading a database loaded by an earlier build: listing currencies inferred from trades.**
An earlier build could store a listing's quote currency from one user's trades
(`currencyInferred` true). The new build reads that as no currency and its first market-data
refresh clears it (the closes stay); until then valuation would still read it. Run this read-only
check against the production database:

```sql
SELECT id, symbol, "quoteCurrency" FROM "MarketSymbol" WHERE "currencyInferred" = true;
```

No rows: deploy. For each row, run `scripts/market-data.ts refresh` with the new code straight
after the deployment and before users sign in, because until a refresh clears it a valuation
build still reads that currency. If the provider still states no currency, an admin links the
instrument again stating its currency (`link --currency`), else its holders are valued from
ledger prices.

One build (the one that first let an admin state a currency, 2026-12-03) stored an admin's
stated currency the same way, so a row found here can also be an admin's decision on a manual
link. The refresh clears it like the others and resolution does not touch a manual link: note
each such row's instrument and currency before deploying, and state the currency again
afterwards. The project's own deployment had no such row when it moved past that build.

### Deploying from GitHub Actions

`.github/workflows/deploy.yml` deploys one commit of `main` to production with the Vercel CLI.
It is for a project whose repository is not connected to Vercel. It never runs on a push to a
branch, so a commit reaches production only when someone with write access asks:

- **Actions → Deploy → Run workflow**, on `main`; or
- push a tag named `deploy-<anything>` on the commit: `git tag deploy-<name> <commit>` and
  `git push origin deploy-<name>`.

It refuses a commit that is not on `main`, and one on which the CI workflow's two jobs have not
passed. CI runs for the newest commit of each push to `main`, so deploy a commit that was the
tip of a push. Vercel then builds the commit as it builds any deployment: the migration step
above runs, and a failed build leaves the previous deployment serving. One deployment runs at a
time.

It needs three repository secrets (**Settings → Secrets and variables → Actions**, or
`gh secret set <name>`):

| Secret | Value |
|---|---|
| `VERCEL_TOKEN` | A token of the Vercel account that owns the project: **Account Settings → Tokens**, scoped to the project's team, with an expiry you note. The CLI's own sign-in cannot create one. |
| `VERCEL_ORG_ID` | `orgId` in `.vercel/project.json` after `vercel link`. |
| `VERCEL_PROJECT_ID` | `projectId` in the same file. |

The token can deploy to the team and read its projects' environment variables, so treat it as
you treat `AUTH_SECRET`; revoke it under **Account Settings → Tokens** and set a new one when it
expires or leaks. A pull request from a fork cannot start the workflow and is never given the
secrets. The workflow's log is public when the repository is, and the CLI prints the deployment's
addresses and the whole build log, so the workflow shows none of the CLI's output: on a failure
only the CLI's own error lines with every address removed. The build log is in the Vercel
dashboard.

### Function durations

All functions run on Fluid compute. The Hobby limit is 300 s, both the default and the maximum
[docs: https://vercel.com/docs/functions/limitations]. New projects have Fluid compute on by
default [docs: https://vercel.com/docs/limits]. **[first deploy]**: confirm it is on (step 4.2);
without it, Hobby functions are limited to far less, and the commit route can need more.

Each route sets `export const maxDuration`. `src/lib/deploy/__tests__/platform-config.test.ts`
derives each route's worst case from the code's own limits and checks it fits.

A budgeted run starts no provider request once less than its reserve is left, so its worst case
is counted from that last start. A candidate's check that has started can make two provider
requests (the chart and the run's one FX request, 32.5 s each) and then store the FX rates in a
transaction; resolution then publishes in a second transaction, and a third follows a
publication that found the listing's currency changed. Inside a user's request each of these
transactions waits at most 5 s for a connection and runs at most 30 s
(`REQUEST_TRANSACTION_OPTIONS` in `src/lib/market-data/store.ts`); one that runs longer fails the
request and writes nothing, and its instrument stays due. "The check" below is the two requests
and the FX store (100 s); "resolution's tail" is the check and the two publication transactions
(170 s).

| Route | Seconds | Worst case it covers | Measured locally (20,000-row file) |
|---|---|---|---|
| `GET /api/cron/market-data` | 300 | the 210 s refresh budget plus one provider request still running (15 s timeout, a retry after 2 s, 15 s) | the four seeded listings take seconds |
| `POST /api/imports/[id]/commit` | 300 | four serializable attempts of at most 5 s wait + 30 s each (140 s), the pending-instrument count with no provider request (the ledger's instrument ids and, when one may be pending, its instrument facts, which decrypt the ledger: a 20 s allowance), and the rebuild (60 s): 220 s. Since WP32 phase 1 the commit makes no market-data request; the import form's prepare loop or the next page the user opens matches new instruments. The read of the transfer count from the build just stored is not counted (it is one snapshot read, inside the 80 s left) | commit 15.7 s; with the old backfill and rebuild through `next start` 16.4 s (not measured again without the backfill) |
| `POST /api/imports/[id]/rollback` | 300 | four serializable attempts (140 s) and the rebuild | not measured; the same kind of transaction |
| `POST /api/imports/[id]/discard` | 180 | four serializable attempts (140 s) | not measured |
| `POST /api/imports/preview` | 120 | the staging transaction (35 s) plus parsing and sealing | 7.2 s; 6.4 s through `next start` |
| `POST /api/analytics/recompute` | 120 | a forced rebuild | 5.4 s (18,000 trades over ten years, 20 instruments) |
| `POST /api/transfers` | 120 | one transaction recording the decisions (5 s wait + 30 s) and the rebuild | not measured; at most 100 decisions of each kind |
| `POST /api/market-data/prepare` | 245 | one 16 s step's last start at 12 s, resolution's tail (170 s), then the 60 s rebuild allowance: 242 s. A step normally ends within its 16 s | not measured separately |
| `POST /api/market-data/refresh` | 130 | reading the body (at most 256 bytes, the trigger), the user's instrument ids, listing choices, and the links they name (a 20 s allowance); the 20 s page-open budget's last start at 16 s (no claim waits for a row lock, `SKIP LOCKED`, listings and WP31's currency pairs alike; the budget is checked after each chunk's claims, immediately before its recent-sessions request, which carries the pairs beside the listings, immediately before each per-listing request, a full refetch included, and inside the FX fill after its planning reads, immediately before its request; the pairs' planning reads come before the first check); then one provider request (32.5 s) and one transaction (5 s wait + 30 s), which also stores that answer's quotes and live rates; then the pending-instrument count, which may decrypt the ledger, and the valuation state, whose fingerprint also digests the quote and live-rate tables (a second 20 s allowance): 20 + 16 + 32.5 + 35 + 20 = 123.5 s, as before WP31 (unused claims of listings and pairs are given back without waiting for a row lock). The pool's wait for plain reads is not counted. It never rebuilds. A refresh normally ends in a second or two | not measured |
| `GET /api/export` | 300 | streaming for as long as the client downloads | 63 MB in 5.1 s |
| `GET /api/listings/summary` | 30 | one read of the user's ledger and the listings it names (a 20 s allowance); no provider request | not measured |
| `POST /api/listings/check` | 195 | the fetch starts within the 30 s listing budget less its 4 s reserve (26 s), then the check (100 s) and the choice transaction (5 s wait + 60 s): 191 s | not measured |
| `PUT` and `DELETE /api/listings/choice` | 195 | the PUT as the check; the DELETE needs only the choice transaction (65 s), and one file has one duration | not measured |
| `POST /api/listings/lookup` | 130 | the last listing's fetch starts by 26 s, then its check (100 s): 126 s; it writes only the fetch audit and the FX rates | not measured |
| `POST /api/listings/suggest` | 240 | the 45 s suggest budget less its 20 s reserve (no provider request starts after 25 s), then resolution's tail (170 s): 195 s; for a usable link, the check and a choice transaction (190 s). The model call starts only with 25 s left and ends by its 20 s timeout, so it is never the request still running | not measured; the model's latency from Vercel is unverified, and its client timeout is 20 s |

Every other route keeps the platform default of 300 s.

The measured times come from a shared 4-CPU development host at load average 1.5 to 2.7;
Vercel's CPU is not measured. **[first deploy]**: time a 20,000-row commit (section 5,
check 10). The commit's own serializable transaction is limited to 30 s. On this host it took
about 15 to 19 s, and under heavy load (average 7.7 on 4 CPUs) one attempt passed 30 s and was
refused. A refused commit changes nothing: the transaction rolls back and the batch stays
staged. If the deployed commit takes more than about 20 s, lower `MAX_STATEMENT_ROWS` in
`src/lib/import/limits.ts` (20,000 today).

A function stopped at its limit in the middle of a rebuild leaves that user's build lease held
for up to 15 minutes. Update now then answers "busy" until the lease expires.

### The daily cron

`vercel.json` schedules `GET /api/cron/market-data` at `0 5 * * *` (05:00 UTC). On Hobby a
cron runs at most once a day, at any time within the scheduled hour (05:00 to 05:59 UTC), and a
more frequent expression fails the deployment [docs:
https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing]. Vercel calls it on the
production deployment only, sends `Authorization: Bearer <CRON_SECRET>` when `CRON_SECRET` is
set, and does not retry a failed run [docs:
https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs].

- **Why 05:00 UTC.** It falls after the previous day's closes on the London and US exchanges
  and the ECB's daily reference rates, and before European mornings.
- **One run a day is enough.** The run prunes old fetch bodies, deletes expired session rows,
  fills missing FX days, and fetches due listings, stalest first, one request per listing (the
  full per-listing fetch: splits, revised history, currency). Requests to the price provider go
  one at a time, at least `MARKET_DATA_MIN_INTERVAL_MS` apart: 250 ms by default since WP30
  (1.5 s before). With about 1.25 s allowed for each request's own time and its transaction, the
  210 s budget covers at least 135 listings a run; at the measured request times it covers
  several hundred. A run that hits the budget reports `budgetExhausted`, and what it did not
  reach stays due for the next run.
- **The pacing can still be changed without a deploy of code:** set `MARKET_DATA_MIN_INTERVAL_MS`
  (milliseconds, a whole number, 0 or more) in the project's environment variables and redeploy.
  The value applies per function instance, so two instances at once can each send at that pace.
  The 250 ms default rests on twelve unpaced chart requests in a row from the development host,
  all answered in about 0.08 s each; the provider publishes no limit, and how it treats
  Vercel's shared addresses is not verified. If the cron or a page reports `rateLimited`, set it
  back to `1500`.
- **Opening a page tops up prices too (WP30).** When a signed-in user opens an analytics page,
  `POST /api/market-data/refresh` adds the newest finished sessions' closes for the listings that
  user's valuation uses, twenty listings per request, and fills FX; a listing is asked for at
  most once an hour by anyone (`TOP_UP_MIN_GAP_MS`). The cron still makes its full per-listing
  fetch of every listing each day: the top-up only appends and never replaces it
  (docs/ARCHITECTURE.md "Price Top-Up on Open").
  Instruments new to a user are not left to the cron: their listings and history are found in
  that user's requests after an import (`POST /api/market-data/prepare`): the import form's
  prepare loop while the user stays (at most five minutes), else a later visit to an analytics
  page, or to the Instrument prices page while it lists instruments still being matched, within
  the page-open throttle and a few steps a visit (WP32 phase 1). No other page continues it. The import commit itself makes no
  market-data request.
- **Live prices (WP31).** The same requests also store each listing's latest trade
  (`MarketQuote`) and each needed currency's live rate against the euro (`LiveFxRate`, from the
  pairs `EUR<CCY>=X`), which today's figures use until the closes and the day's ECB rates arrive
  (docs/ARCHITECTURE.md "Live Quotes and Rates"). With live prices a listing is asked for at most
  every 5 minutes on page open and every minute on a press of Refresh (by anyone); per-listing
  fallback fetches and FX keep the hour. A rebuild follows a refresh that moved a quote or a
  rate the user's build used, so on a trading day a page open is usually followed by one
  rebuild. Nothing new in Vercel: no new environment variable, route, or cron, and the refresh
  route's duration is unchanged (its derivation in the durations table counts the pairs and the
  live rows); the migration `20261209010000_live_market_data` only creates the two tables. The pair requests are
  the part not checked from Vercel's addresses: watch `market_data.open_refresh` for
  `rateLimited` after the first trading day, and its `rateDropWrongCurrencyCount` and
  `quoteDrop…Count` fields.
- **What a missed run costs.** That day's closes and FX rates arrive with the next run, which
  fetches from where each listing stopped, so nothing is lost permanently. Meanwhile valuation
  carries the last close forward; a close more than 5 days old is labelled `MARKET_STALE`.
  Expired sessions are refused when used and swept at their user's next sign-in, so a missed
  sweep only leaves dead rows. Those rows hold wrapped keys that only their expired cookies
  could open.
- You can always run it by hand: `curl -H "Authorization: Bearer <CRON_SECRET>"
  https://<your-domain>/api/cron/market-data`.
- Vercel also offers "Schedules" (beta), which on Hobby can run every 15 minutes [docs:
  https://vercel.com/docs/schedules/migrate-from-cron-jobs]. It is not used yet.

### Environment checks at start

A production server refuses to start when any of these is true (`productionEnvironmentProblems`
in `src/lib/env.ts`, run from `src/instrumentation.ts`):

- `AUTH_SECRET` or `CRON_SECRET` is missing, too short, a published default or `.env.example`
  placeholder, or the two are equal.
- `DATABASE_URL` or `APP_URL` is unset.
- `APP_URL` is not https (except on localhost).
- `ANALYTICS_DEMO_DATA` is on.
- A non-production deployment's database is the production database.

The message names the variables, never their values. **[local]** `next start` without the
secrets exits at start with `Refusing to start: AUTH_SECRET is not set. CRON_SECRET is not set.`

## 4. Step by step: the first deployment

### 4.1 Choose the regions

Pick one pair. The Vercel region goes in `vercel.json` `regions`; the Neon region is chosen when
the database is created (step 4.3).

| Vercel region | Neon region | Location |
|---|---|---|
| `iad1` (Vercel's default, and what `vercel.json` has now) | `aws-us-east-1` | Washington, D.C. / N. Virginia |
| `cle1` | `aws-us-east-2` | Ohio |
| `pdx1` | `aws-us-west-2` | Oregon |
| `fra1` | `aws-eu-central-1` | Frankfurt |
| `lhr1` | `aws-eu-west-2` | London |
| `sin1` | `aws-ap-southeast-1` | Singapore |
| `syd1` | `aws-ap-southeast-2` | Sydney |
| `gru1` | `aws-sa-east-1` | São Paulo |

Sources: [docs: https://vercel.com/docs/functions/configuring-functions/region] (Hobby runs
functions in a single region; the default is `iad1`) and [docs:
https://neon.com/docs/introduction/regions]. To use a pair other than `iad1`, change
`"regions": ["iad1"]` in `vercel.json`, commit, and deploy. The unit test accepts any region in
this table.

### 4.2 Create the Vercel project

1. In the Vercel dashboard: **Add New → Project**. Import your Git repository, or, deploying from
   your machine, run `vercel link` in the checkout. Framework preset: **Next.js**. Leave the build
   command alone: `vercel.json` sets it to `npm run vercel-build`.
2. An import from Git may start a first deployment at once. It fails at the migration gate
   ("PRODUCTION_DATABASE_HOST is not set"), which is expected and harmless: nothing was
   migrated or deployed.
3. **Settings → Functions:** confirm **Fluid compute** is on. Confirm the function region
   shows the one from `vercel.json` (it does after the next deployment).
4. **Settings → Deployment Protection:** Vercel Authentication with Standard Protection is on
   by default for new projects. It protects every URL except the production domain [docs:
   https://vercel.com/docs/deployment-protection]. Keep it: preview URLs then answer only you.
   For scripted checks against a preview (section 5), create a **Protection Bypass for
   Automation** secret there and send it as the `x-vercel-protection-bypass: <bypass-secret>`
   header [docs:
   https://vercel.com/docs/deployment-protection/methods-to-bypass-deployment-protection/protection-bypass-automation].

### 4.3 Create the Neon database through the Vercel Marketplace

1. In the project: **Storage → Create Database → Neon** (the Vercel-managed integration).
   Choose the Neon region paired with your Vercel region, and the Free plan.
2. Connect it to the project. Select **Production** for the environment. For previews, either
   tick **Preview** and enable **Create database branch for deployment → Preview** (Git
   deployments; section 12), or leave Preview unticked and follow section 12's manual option.
   Do not give previews the production database.
3. The integration sets `DATABASE_URL` (pooled) and `DATABASE_URL_UNPOOLED` (direct), plus
   `PGHOST`, `PGHOST_UNPOOLED`, and the other `PG*` and legacy `POSTGRES_*` variables [docs:
   https://neon.com/docs/guides/vercel-managed-integration]. The application uses only the
   first two.
4. In the Neon console (reachable from the Storage tab), open **Connect** and copy two strings
   for your own use (step 4.7 and section 7). They contain the database password, so keep them
   in a password manager, never in a file in the repository:
   - the **direct** connection string, with Connection pooling off: `<neon-direct-url>`
   - its host, the part after `@` and before `/`, without `-pooler`:
     `<neon-direct-host>`, which looks like `ep-<words>-<digits>.<region>.aws.neon.tech`.

### 4.4 Set the region in `vercel.json`

If you chose a pair other than `iad1` / `aws-us-east-1`, edit `vercel.json` now, commit, and
push (or keep it for the CLI deploy).

### 4.5 Set the environment variables

In **Settings → Environment Variables**. Values take effect for deployments built after the
change, so redeploy after changing one [docs: https://vercel.com/docs/environment-variables].

| Variable | Environments | Value | Notes |
|---|---|---|---|
| `DATABASE_URL` | set by the integration | the pooled Neon string | The application's connection. Optionally append `&connect_timeout=15` (section 3). |
| `DATABASE_URL_UNPOOLED` | set by the integration | the direct Neon string | Used by the build's migrations. |
| `DIRECT_DATABASE_URL` | optional, Production only | the direct Neon string | Only if you prefer it to `DATABASE_URL_UNPOOLED`; when set it wins. Never set it for Preview. |
| `PRODUCTION_DATABASE_HOST` | Production **and** Preview | `<neon-direct-host>` | Not a secret: no user or password. Without it every build that has a database refuses. |
| `AUTH_SECRET` | Production (and a **different** value for Preview) | `openssl rand -base64 48` | Encrypts session cookies. At least 32 characters. Rotating it signs everyone out and loses no data (section 8). |
| `CRON_SECRET` | Production (and a different value for Preview) | `openssl rand -hex 32` | Vercel sends it to the cron. Letters and digits only (it travels in a header). At least 16 characters, not equal to `AUTH_SECRET`. |
| `APP_URL` | Production; Preview may use the same value | `https://<your-domain>` | The production origin. Mutating requests must come from it or from the origin they were addressed to, so preview URLs work too. **[first deploy]** (check 7). |
| `SIGNUP_MODE` | Production, Preview | `closed`, `invite`, or `open` | Section 1. Anything else reads as closed. |
| `SIGNUP_INVITE_CODE` | only with `invite` | `openssl rand -base64 24` | At least 16 characters; shorter behaves as closed. |
| `MARKET_DATA_ENABLED` | Production, Preview | `true` | `false` values everything from ledger trade prices (labelled estimates) and sends nothing to providers. |
| `OPENFIGI_API_KEY` | optional | your OpenFIGI key | Raises OpenFIGI's limits. Sent only as a header. |
| `ANTHROPIC_API_KEY` | optional, Production only | a key of its own, with a spend limit set in the Anthropic Console | Turns on model-suggested listings. Sensitive. Unset means off: nothing is sent and `POST /api/listings/suggest` answers 503. Sent only as the request's authorisation header; never logged or stored. |
| `YAHOO_CHART_BASE_URL`, `YAHOO_USER_AGENT`, `FRANKFURTER_BASE_URL`, `OPENFIGI_BASE_URL`, `MARKET_DATA_MIN_INTERVAL_MS` | leave unset | built-in defaults | Change only to work around a provider problem. `MARKET_DATA_MIN_INTERVAL_MS` defaults to 250; `1500` restores the pace before WP30 ("The daily cron"). |

Do not set `ANALYTICS_DEMO_DATA` (production refuses it) or `NODE_ENV` (Vercel sets it).

### 4.6 The first production deployment

Push to the production branch, or run `vercel deploy --prod`. In the build log, expect:

```
deploy-migrations: Production build: migrating the production database over its direct connection. (after the build, from DATABASE_URL_UNPOOLED)
...
deploy-migrations: Production build: migrating the production database over its direct connection. (from DATABASE_URL_UNPOOLED)
Datasource "db": PostgreSQL database "<db>", schema "public" at "[redacted]:5432"
Applying migration `20261130000000_init`
All migrations have been successfully applied.
```

Then open `https://<project>.vercel.app/api/health`. It should answer `{"ok":true,...}`.

### 4.7 Create the first user

From your checkout, against the **direct** connection:

```bash
DATABASE_URL='<neon-direct-url>' DIRECT_DATABASE_URL='<neon-direct-url>' \
  npx tsx scripts/bootstrap-user.ts --email <owner-email>
```

- It asks for the password twice, without echo. To pass it non-interactively, set
  `PORTFOLYTICS_PASSWORD`, but that leaves it in your shell history.
- **The recovery code is printed once, in this terminal, and is stored nowhere.** The database
  keeps only the data key wrapped under it. Write it down offline. Losing both the password and
  the recovery code loses the data, by design.
- The role defaults to ADMIN, the only role that can link shared market listings by hand. Add
  `--base-currency <XXX>` for a base currency other than GBP.
- Then sign in at `https://<your-domain>/login`. In Settings you can issue a new recovery code
  later (it asks for your password).

The scripts that read a user's ledger work the same way, and each asks for that user's
password. Examples: `npx tsx scripts/valuation.ts verify --user <owner-email>` and
`npx tsx scripts/market-data.ts status`.

### 4.8 Your own domain (optional)

**Settings → Domains → Add** `<your-domain>`, then follow Vercel's DNS instructions. Set
`APP_URL=https://<your-domain>` and redeploy. The session cookie (`__Host-` prefix) is per host,
so signing in on the new domain is a fresh sign-in.

## 5. First-deployment checks

These are WP7's checklist from the security review (`docs/PLAN.md` WP7), plus the facts above
marked **[first deploy]**. Record each result in `docs/PLAN.md` under WP7.

**Where to run them.** The plan asks for the first preview deployment. A preview needs its own
database (section 12) and preview values of `AUTH_SECRET`, `CRON_SECRET`, `APP_URL`, and
`PRODUCTION_DATABASE_HOST`. Create a synthetic canary user there with step 4.7 against the
preview database's direct URL. Its data goes when the preview database is deleted. Send
`x-vercel-protection-bypass: <bypass-secret>` with every `curl` to a preview URL, or use a
browser signed in to Vercel. The cron (check 8) runs only on production; there, use
`curl` by hand with the production `CRON_SECRET`.

In the commands below, `<base>` is the deployment's URL, and `<cookie>` is the value of the
`__Host-portfolytics_session` cookie, copied from the browser's developer tools after signing
in as the canary user.

1. **Build log.** The gate's decision line appears, and nothing in the log shows a password,
   user, connection string, or database host (they read `[redacted]`).
2. **Health.** `curl -s <base>/api/health` answers `{"ok":true,"service":"portfolytics"}`.
3. **Session cookie.** Sign in, then look at the cookie in the browser's developer tools.
   `__Host-portfolytics_session` must be `Secure`, `HttpOnly`, `SameSite=Lax`, path `/`, with
   no `Domain`. After signing out, run `SELECT count(*) FROM "Session";` with `psql
   '<direct-url>'`: it is one lower. **[local]**: through `next start` the cookie carried exactly
   these attributes.
4. **Caching through the CDN.** Run `curl -s -o /dev/null -D - -H "Cookie:
   __Host-portfolytics_session=<cookie>" <base>/`. Expect
   `cache-control: private, no-cache, no-store, max-age=0, must-revalidate`, and no
   `x-vercel-cache: HIT`. Request the same page as a second user (another browser, another
   canary): it shows that user's own page. Vercel's CDN does not cache a response that is
   `private`, `no-store`, or sets a cookie [docs: https://vercel.com/docs/caching/cdn-cache].
5. **Headers through the CDN.** In the same response, expect `content-security-policy` with a
   `nonce-...` that differs on every request, plus `x-content-type-options: nosniff`,
   `referrer-policy: same-origin`, `x-frame-options: DENY`,
   `strict-transport-security: max-age=63072000; includeSubDomains`,
   `cross-origin-opener-policy: same-origin`, and `permissions-policy: camera=(), ...` (the
   last three since WP10; Vercel may also send its own `strict-transport-security` on its
   domains, which is fine as long as one arrives). Then click through every page in a browser
   and check the developer console shows no CSP violation.
6. **API responses.** `curl -s -D - -o /dev/null -H "Cookie: ..." <base>/api/analytics/status`
   shows `cache-control: private, no-store`.
7. **Origin check on both kinds of URL.** Sign in, upload a small file, and press Update now on
   the production domain **and** on a preview URL. Each mutating request is allowed when its
   `Origin` is the address it was sent to. That depends on the platform passing the original
   host and protocol to the app, which **[first deploy]** must confirm. A 403 "Cross-origin
   request refused" means it does not: record it and stop.
8. **The cron, and Yahoo from Vercel's addresses.** Settings → Cron Jobs lists
   `/api/cron/market-data`. Run it by hand: `curl -s -H "Authorization: Bearer <CRON_SECRET>"
   https://<your-domain>/api/cron/market-data`.
   - Expect `refresh.status` `OK` (or `PARTIAL`) and `listingsFetched` of at least 4 on the
     first run: the four seeded benchmark listings. Expect `failures` of 0 and `rateLimited`
     false.
   - Without the header the route answers 401; with `CRON_SECRET` unset it answers 503.
   - After the scheduled hour the next day, the Cron Jobs tab shows a successful run. Hobby
     keeps runtime logs for only 1 hour [docs: https://vercel.com/docs/logs/runtime], so read
     the run's log line (`market_data.cron_run`) within the hour, or rely on the status data.
   - Open Overview signed in the next morning after the cron, then again after the London or
     New York close: the evidence strip reads "Prices at <date> · updating" for a moment and then
     shows the newer date. The log line `market_data.open_refresh` gives `requestCount`,
     `appendedCount`, `fallbackCount`, `rateLimited`, and `durationMs`. A `rateLimited` true here
     first means setting `MARKET_DATA_MIN_INTERVAL_MS=1500` ("The daily cron").
   - **If Yahoo refuses** (`failures` above 0 with `listingsFetched` 0, `rateLimited` true, or
     listings turning `FAILING` in `npx tsx scripts/market-data.ts status`): set
     `MARKET_DATA_ENABLED=false` and redeploy. Valuation then uses the ledger's trade prices,
     labelled as estimates, and nothing else changes. Record the failure: choosing another
     price source is a decision for then (`docs/PLAN.md` WP7).
9. **The streamed export above 4.5 MB.** Generate a synthetic file with
   `npx tsx scripts/synthetic-statement.ts --rows 20000 > synthetic-20000.csv`. Upload it as
   the canary user on the Imports page (a new account; "Transactions CSV"), commit, then
   download the export from Settings. It must arrive whole: over 10 MB of JSON that opens in a
   viewer. The platform's 4.5 MB limit does not apply to streamed responses [docs:
   https://vercel.com/docs/functions/limitations]. **[local]**: through `next start`, a 49.7 MB
   export arrived with `Transfer-Encoding: chunked` and no `Content-Length`.
10. **Commit time at the row cap.** In check 9, note how long the commit took (the browser's
    network panel, request `.../commit`). Over about 20 s: lower `MAX_STATEMENT_ROWS`
    (section 3, "Function durations"). Also watch for an out-of-memory failure in the logs
    (section 13, "Memory").
11. **Platform logging canary.** The console guard redacts what the application and Next.js
    print. This check looks at what the platform itself prints. On a throwaway branch that you
    never merge, add the two files below, deploy that branch as a preview with its own database,
    and request both paths.

    `src/app/api/platform-canary/route.ts`:

    ```ts
    export const dynamic = "force-dynamic";
    export async function GET() {
      void Promise.reject(new Error("PLATFORM-CANARY-REJECTION-<random>"));
      throw new Error("PLATFORM-CANARY-ROUTE-<random>");
    }
    ```

    `src/app/platform-canary/page.tsx`:

    ```tsx
    export const dynamic = "force-dynamic";
    export default function Page(): never {
      throw new Error("PLATFORM-CANARY-PAGE-<random>");
    }
    ```

    Replace `<random>` with a fresh value (`openssl rand -hex 8`). Request
    `<base>/api/platform-canary` and `<base>/platform-canary` once each. Make the first request
    after the deployment has been idle, so it is a cold start. Then search the deployment's
    runtime logs for `PLATFORM-CANARY`. Expect **no match**: only `next.request_failed` lines
    carrying an error class and location, and the platform's own request lines. Read the cold
    start's lines too (what the runtime prints before `register()` runs). Then delete the
    preview deployment, its database branch, and the branch.
12. **Rate limits.** Configure section 6. Then send more than the limit in a minute:
    `for i in $(seq 1 15); do curl -s -o /dev/null -w "%{http_code}\n" -X POST -H "Origin:
    <base>" -H "Content-Type: application/json" -d '{"email":"nobody@example.invalid","password":"x"}'
    <base>/api/auth/login; done`. Expect the last responses to be 429 from the platform.
13. **Installing the app.** On production (a preview behind deployment protection refuses the
    manifest request). In Chrome or Edge on a desktop, open `<base>` and use the install button
    in the address bar; on Android, the browser menu's "Install app" or "Add to Home screen";
    on an iPhone or iPad, Safari's Share menu, "Add to Home Screen". Expect the app's name and
    icon, a window of its own with no address bar, and sign-in that is still there after the
    app is closed and opened again. Expect nothing offline: with the network off, the app shows
    the browser's offline page. In Chrome's developer tools, Application, Manifest, expect no
    warnings.

Afterwards, delete the canary user from a database you keep. Run `DELETE FROM "User" WHERE
email = '<canary-email>';` over the direct connection. A user's rows go with the user row.

## 6. Rate limits on the Hobby plan

The security review asked for platform rate limits per address on the sign-in, sign-up, and
recovery routes, and per user on the heavy signed-in routes. The in-process scrypt gate
(`src/lib/security/scrypt-gate.ts`) protects only one function instance.

What Hobby allows [docs: https://vercel.com/docs/vercel-firewall/vercel-waf/rate-limiting,
https://vercel.com/changelog/rate-limiting-now-available-on-hobby-with-higher-included-usage-on-pro,
https://vercel.com/pricing]:

- **One** rate-limit rule per project.
- Counting by IP address or JA4 fingerprint only. "Per user" would need a header key, which
  is Enterprise only.
- A fixed window of 10 s to 10 minutes.
- 1,000,000 allowed requests a month included.
- Up to 3 custom firewall rules.

**[first deploy]**: the Firewall page shows the same allowance.

Configure the one rule for the routes that cost a password derivation without a session:

- **Firewall → Configure → New rule**, action **Rate Limit**.
- Condition: Request Path equals any of `/api/auth/login`, `/api/auth/signup`,
  `/api/auth/recover`, `/api/auth/recovery-code`. Method POST.
- Key: IP. Window: 60 s. Limit: 10 requests. Then: deny with 429.

The heavy signed-in routes (`GET /api/export`, `POST /api/analytics/recompute`,
`POST /api/imports/preview`, `POST /api/market-data/prepare`, `POST /api/market-data/refresh`)
get no platform limit on Hobby:
the single rule is better spent on unauthenticated routes. They require a signed-in session,
and with sign-up `closed` only users you created can call them. Before opening sign-up, or on
Pro (more rules), add a second rule:

- The same paths.
- Key: IP. Window: 60 s. Limit: 30 requests.

The import form calls `prepare` at most about every 16 s while it works (sooner when a step
finishes early), so 30 a minute leaves room. An analytics page calls `refresh` at most once per
tab every 10 minutes on its own (and `prepare` up to four times after it while instruments have
no listing), plus once per press of Refresh; whatever the calls, a listing is asked of the
provider at most every 5 minutes on page open and every minute on a press (WP31), and its
per-listing fallback fetch at most once an hour.

The listing routes (`/api/listings/`, WP28) let a signed-in user make price-provider requests on
demand: a check, a choice, and a lookup each fetch up to a few listings within a 30 s budget.
They are bounded by that budget and by the providers' own pace in each function instance, not by
a platform limit, while Hobby's one rule covers the password routes. The second rule above, when
there is room for it, should cover them too: add the path prefix `/api/listings/` (methods POST,
PUT, and DELETE; key IP; window 60 s; limit 30 requests). The review page makes one request per
action the user takes, so 30 a minute leaves room.

## 7. Backups and restore

The database holds ciphertext for everything a user owns. A dump is therefore a dump of
ciphertext, plus the plaintext metadata and shared market data `docs/PRIVACY_MODEL.md` lists.
It is still sensitive (emails, activity pattern, sizes): store it encrypted, for example in an
encrypted disk image or a password manager's file store.

- **Neon's own history.** The Free plan can restore the database to any point in the last 6
  hours ("instant restore", up to 1 GB of changes) [docs:
  https://neon.com/docs/introduction/plans]. Use it for a mistake noticed quickly.
- **History keeps signed-out sessions** (second security review; `docs/PRIVACY_MODEL.md`
  "What it does not give"). A session row deleted by sign-out stays in that restore history, and
  in every dump, until the history expires or the dump is destroyed; with the cookie and
  `AUTH_SECRET` it still yields that user's data key. So keep the restore window as short as
  recovering from your own mistakes allows (the Free plan's 6 hours is already short; on a paid
  plan do not raise it without a reason), record the value you chose in `docs/PLAN.md` WP7's
  checklist, and treat old dumps as you would the live database: delete the ones you no longer
  need.
- **A dump you keep**, over the direct connection; pg_dump fails through the pooler [docs:
  https://neon.com/docs/manage/backup-pg-dump]:

  ```bash
  pg_dump -Fc -v -d '<neon-direct-url>' -f portfolytics-$(date +%Y-%m-%d).dump
  ```

  Weekly is a sensible start, and after every large import. Each dump counts against Neon's
  5 GB monthly egress on Free.
- **Restore into a fresh database**, never over the live one while it serves. For example, a
  new Neon branch, or a new project in the same region:

  ```bash
  pg_restore -v --no-owner -d '<new-direct-url>' portfolytics-<date>.dump
  psql '<new-direct-url>' -c 'DELETE FROM "Session";'
  ```

  Deleting the restored session rows matters. A dump holds the session rows that existed when
  it was taken, so restoring one would bring back sessions that were signed out since; a
  cookie from them would work again until it expired. With the rows deleted, everyone signs in
  again.

  Then point `DATABASE_URL`, `DATABASE_URL_UNPOOLED`, and `PRODUCTION_DATABASE_HOST` at the new
  database and redeploy. `prisma migrate deploy` sees the restored `_prisma_migrations` table
  and applies only what is newer.
- **What a restore means for users.** Each user's data returns to the dump's moment. So do
  their wrapped keys: the password and recovery code valid at that moment work again, and
  later ones do not. `AUTH_SECRET` is not in the database, so it needs no restoring. The
  privacy model's "The data key never rotates" applies: an old dump plus an old password opens
  that dump's data.

## 8. Rotating `AUTH_SECRET` and `CRON_SECRET`

A deployment keeps the values it was built with. A change takes effect only in a new
deployment. An Instant Rollback brings back the old deployment with its old values [docs:
https://vercel.com/docs/schedules/cron-jobs/manage-cron-jobs].

- **`AUTH_SECRET`.** Generate a new value (`openssl rand -base64 48`), replace it for
  Production, and redeploy.
  - Every session cookie and every known-device cookie stops opening, so everyone signs in
    again.
  - No data is lost or re-encrypted: `AUTH_SECRET` protects cookies only.
  - Session rows from old cookies stay until they expire and the cron sweeps them; they cannot
    be opened without their cookie's key. To clear them at once, run `DELETE FROM "Session";`.
  - Rotate it if it may have leaked, and after restoring a backup.
- **`CRON_SECRET`.** Generate a new value (`openssl rand -hex 32`), replace it, and redeploy.
  The new deployment both sends and expects the new value, so there is no gap. After a
  rollback, the older deployment uses its own older value consistently.
- **The database password.** Rotate it in the Neon console. The integration resyncs the
  Vercel variables [docs: https://neon.com/docs/guides/neon-managed-vercel-integration]. Then
  redeploy, and update your password manager's copy of the direct URL.

## 9. What to watch after launch

- **Database size against the Free plan's 1 GB per project.** Writes are blocked above it, and
  nothing is deleted [docs: https://neon.com/pricing]. **[local]**: a 20,000-row import takes
  about 66 MB (24 MB of transactions, 40 MB of import rows, with indexes), about 3.3 KB per
  imported row. Re-uploading an overlapping statement adds new import rows (duplicates are
  recorded) but no transactions. Check with `psql '<neon-direct-url>' -c "SELECT
  pg_size_pretty(pg_database_size(current_database()));"` or in the Neon console.
- **Neon compute (100 CU-hours a month on Free) and egress (5 GB a month).** Running out
  suspends the database until the next month [docs: https://neon.com/docs/introduction/plans,
  https://neon.com/pricing]. Every analytics page reads and decrypts the user's whole ledger,
  so each page view moves roughly the ledger's stored size from Neon to Vercel. That is an
  estimate from the 613-byte average sealed transaction measured locally: about 2 MB per page
  at 2,500 transactions, 15 MB at 20,000. The Neon console's usage page shows both figures.
- **Function duration and errors.** The Vercel project's Observability tab. A route near its
  `maxDuration` (section 3) needs attention before it starts failing. Hobby keeps runtime logs
  for 1 hour.
- **The cron's result.** The Cron Jobs tab, and `npx tsx scripts/market-data.ts status` against
  the direct URL (listing statuses, latest price dates, failing listings).
- **Vercel's Hobby allowances** (1 M function invocations, 4 hours of active CPU, and 360 GB-hours
  of memory a month [docs: https://vercel.com/pricing]): the Usage tab.

## 10. Rolling back a bad deploy

- **Instant Rollback.** Project overview → **Instant Rollback**. On Hobby you can roll back only
  to the immediately previous production deployment [docs: https://vercel.com/docs/instant-rollback].
  The rolled-back deployment keeps its own environment values and cron definition.
- **The database does not roll back with it.** A deployment whose migration added something is
  still compatible with the previous code if migrations follow "expand, then contract"
  (section 3). If a migration must be undone, write a new migration that undoes it, deploy
  that, and never edit an applied migration.
- If a deploy damaged data (it should not: ledger corrections are import batches, and imports
  roll back from the Imports page), restore from Neon's instant restore or a dump (section 7).
- **Sealed payloads the older code cannot read.** A sealed payload is checked against a strict
  schema when it is opened, so a field added by a newer release makes the older release refuse
  that row. Two such fields exist; after rolling the application back past the change that added
  one, the pages that read it fail for each user until the older code stores a new row of its own:
  - **Reconciliation runs.** The change "Reconcile each evidence set with the ledger as of its own
    day" (commit `e1561ee`) stores `ledgerThrough` on every evidence item. After rolling back
    past it, the Reconciliation page and `GET /api/reconciliation` fail for a user whose newest
    run was stored by the newer code, until the older code stores a new run. Running
    reconciliation again does that: the page's button where the page still renders, or a
    signed-in `POST /api/reconciliation`. The user's export (`GET /api/export`) reads every kept
    run, so it fails until the runs stored by the newer code have aged out of the newest 20 (or
    the application is rolled forward again).
  - **Valuation snapshots.** The change that stores each applied transfer's leg digest writes the
    snapshot's summary in format 3 (engine version 10); earlier code reads formats 1 and 2 only.
    After rolling back past it, whatever reads the summary (the trust strip, the issues, the
    transfers) fails to read a user's build until the older code rebuilds it. The older
    engine version does not match the stored build, so it is stale and any rebuild replaces it:
    `npx tsx scripts/valuation.ts rebuild --user <email>` from the host, any import or rollback,
    or Update now where it still renders. The account and position series stay at format 2, so
    what reads only them keeps working.
- **Listing choices (WP28).** The migration `20261207010000_listing_choices` only creates tables,
  so the older code runs against it unchanged. After rolling the application back past WP28, the
  users' listing choices and the listings' `ListingNeed` rows are ignored (valuation falls back to
  the shared link) and apply again on the next deploy; nothing fails.
- **Live prices (WP31).** The migration `20261209010000_live_market_data` only creates
  `MarketQuote` and `LiveFxRate`, so older code runs against it unchanged and ignores their rows.
  WP31 builds store the summary in format 4 (engine version 12). Step 0 (commit `61a7f77`) ships the
  format-4 reader, so rolling back to a release that has step 0
  but not package 1 reads every stored build (its engine version 11 makes them stale, and its
  next rebuild stores format 3 again). Rolling back past step 0 is the case the snapshot entry
  above describes: whatever reads the summary fails to read a build stored in format 4 until
  the older code rebuilds it (any rebuild replaces it; `npx tsx scripts/valuation.ts rebuild
  --user <email>` from the host). Deploy step 0 before package 1 so a single Instant Rollback
  never goes past it.
- **v1-final (the day order, the two kinds of evidence, the write freeze).** The migration
  `20261210010000_doc_migrated_marker` only adds two nullable columns that the older code neither
  reads nor writes (`BrokerSnapshotSet.statedOffset`, `User.docMigratedAt`), so the older code
  runs against it unchanged. Evidence stored with its offset opens there (the set's payload is the
  same) and is compared in UTC again. Builds made under engine version 13 are stale to the older
  code, whose next rebuild replaces them; the summary format is unchanged (4). Before the move to
  the new version exists nothing sets the marker, so rolling back loses nothing. **Once any user
  has the marker, never roll back past v1-final**: the release before it does not refuse a moved
  user's writes, and a change made there would not be in the new version.

## 11. When a migration fails

The build fails and the current deployment keeps serving. To recover:

1. Read the build log: Prisma's error (P3018) names the migration and the SQL error, with the
   connection details redacted.
2. Inspect the database over the direct connection: `npx prisma migrate status` with
   `DATABASE_URL` and `DIRECT_DATABASE_URL` set to `<neon-direct-url>`. On Postgres a failed
   migration normally rolled back whole. Check that the objects it would create are absent.
3. Either undo any partial change by hand and mark the migration rolled back:
   `npx prisma migrate resolve --rolled-back <migration-name>`. Or finish it by hand and mark
   it applied: `--applied <migration-name>` [docs: https://www.prisma.io/docs/cli/migrate/resolve].
4. Fix the migration in the repository if it was wrong, then deploy again.

Take a dump (section 7) before step 3 if the database holds anything you would mind losing.

## 12. Preview deployments and a Neon branch per preview

A preview must never use the production database. The build refuses a preview whose database
is the production host, and a running preview refuses to start on it.

- **Automatic (Git deployments).** In the Neon integration's settings, enable **Create database
  branch for deployment → Preview**. Each Git branch with a preview deployment gets a Neon
  branch `preview/<git-branch>`, copied from production at creation. Later previews of that Git
  branch reuse it. Its `DATABASE_URL` and `DATABASE_URL_UNPOOLED` are injected into that
  deployment only [docs: https://neon.com/docs/guides/vercel-managed-integration]. The build
  migrates the branch.
  - **A preview branch starts as a copy of production data.** That data is ciphertext, but
    previews run new code against it. Use previews only for code you would deploy.
  - Neon's Free plan allows 10 branches. Delete old preview branches in the Neon console.
  - **[first deploy]**: confirm a preview deployment gets its own branch and its build log
    says "A preview build with its own database: migrating it."
- **Manual (CLI deployments, or no copy of production).**
  1. In the Neon console, create a branch (for example `checks`) from production, or an empty
     database.
  2. Copy its pooled and direct URLs into **Preview**-scoped `DATABASE_URL` and
     `DATABASE_URL_UNPOOLED`.
  3. Deploy with `vercel deploy`.
- **No preview database.** Previews then have no database variables. The build skips
  migrating, and the running preview refuses to start (`DATABASE_URL is not set`). That is
  safe, but such a preview cannot be used for the checks.

Preview builds also need `PRODUCTION_DATABASE_HOST` (the production host, so they can tell they
are not on it) and their own `AUTH_SECRET` and `CRON_SECRET`.

## 13. Reference: limits checked against the platform

| Limit (Hobby) | Documented | What the code does | Changed in 7a |
|---|---|---|---|
| Request body | 4.5 MB [docs: https://vercel.com/docs/functions/limitations] | uploads capped at 4 MiB compressed plus 64 KiB of form (4,259,840 bytes); manual evidence 1,000,000 bytes; other JSON bodies 1 to 4 KiB; all read with a running count | no; next.config's unreachable 8 MB server-action limit removed (no server actions exist) |
| Response body, buffered | 4.5 MB, except streamed responses [docs: same page] | the export streams; the commit and rollback answers are bounded (about 300 bytes; the commit answered about 20 MB at 20,000 rows before); the preview answer is at most 500 rows plus 500 held-out rows (113 KB measured at the cap); lists are at most 500 rows | export streamed; commit and rollback answer `importBatchOutcome` |
| Duration | 300 s default and maximum with Fluid compute [docs: same page] | `maxDuration` per route (section 3) | set per route; the cron budget raised from 45 s to 210 s |
| Memory | 2 GB / 1 vCPU, fixed on Hobby [docs: same page] | see "Memory" below | no |
| Cron | once a day, within the hour; no retry [docs: https://vercel.com/docs/schedules/cron-jobs/usage-and-pricing] | one daily run (section 3) | `vercel.json` |
| Regions | one function region on Hobby [docs: https://vercel.com/docs/functions/configuring-functions/region] | one region in `vercel.json` | `vercel.json` |
| Rate limiting | one rule, IP or JA4 keys, 10 s to 10 min windows [docs: section 6] | section 6 | configuration only |
| Runtime logs | 1 hour on Hobby [docs: https://vercel.com/docs/logs/runtime] | redacted lines only (`src/lib/log.ts`) | no |
| Rollback | the immediately previous deployment on Hobby [docs: https://vercel.com/docs/instant-rollback] | section 10 | no |
| Neon pooler | transaction mode; protocol prepared statements; 120 s connection wait [docs: https://neon.com/docs/connect/connection-pooling] | section 3 | no |
| Neon Free | 1 GB storage per project, 100 CU-hours, 5 GB egress, 10 branches, scale to zero after 5 min, 6 h restore [docs: https://neon.com/docs/introduction/plans, https://neon.com/pricing] | section 9 | no |

**Memory.** These figures come from a 20,000-row file at the cap, each step in its own process,
measured locally as peak process memory. They include about 115 to 130 MB of baseline.

| Step | Peak process memory | JS heap growth |
|---|---|---|
| Preview | 947 MB | 220 MB |
| Commit | 703 MB | 353 MB |
| Forced rebuild | 545 MB | — |
| Streamed export of 63 MB | 309 MB | about 75 MB |
| The old buffered export, for comparison | 568 MB | 275 MB |

Most of the preview's memory is outside the JavaScript heap. That is most likely the Prisma
query engine handling the batch's single 20,000-row insert (not verified). One scrypt
derivation takes 128 MiB, and the in-process gate allows at most three at once (384 MiB).

One heavy request fits in 2 GB with room to spare. Fluid compute may run several requests in
one instance, though, so two 20,000-row previews at once in one instance could approach the
limit. **[first deploy]**: watch for out-of-memory failures. If they appear, lower
`MAX_STATEMENT_ROWS`, or insert a preview's import rows in chunks (a possible follow-up).

**Scrypt and the session derivation.** Sign-in costs one scrypt derivation (N=2^17, r=8, p=1:
128 MiB, a few hundred milliseconds), well inside both the memory and the duration limits.

### Facts in this runbook that the first deployment must confirm

1. Prisma works through Neon's pooler for every route, as it does through local PgBouncer in
   the same mode (sections 3 and 5).
2. Fluid compute is on, and `maxDuration` up to 300 s applies to each route (functions
   manifest). The commit at 20,000 rows stays under about 20 s on Vercel's CPU, with no
   out-of-memory failure (checks 9 and 10).
3. The `Origin` check allows the production domain and preview URLs, which depends on the host
   and protocol the platform passes to Next.js (check 7).
4. Yahoo's chart API answers from Vercel's addresses (check 8).
5. The streamed export above 4.5 MB arrives whole through the platform (check 9).
6. `Cache-Control`, the security headers, and the session cookie arrive through the CDN
   unchanged, and no private page is cached (checks 3 to 6).
7. The platform's own logs show no canary, on a cold start too (check 11).
8. The Hobby firewall allows the rate-limit rule in section 6, and it answers 429 (check 12).
9. Neon's branch per preview gets its own database and the build migrates it (section 12).
10. A cold Neon database answers within Prisma's connect timeout; otherwise add
    `connect_timeout=15` (section 3).
11. The cron runs once a day in its hour and its run completes within the budget (check 8,
    section 9).
12. Yahoo's multi-listing request (`/v7/finance/spark`) answers from Vercel's addresses at the
    250 ms pace without 429s, and the page-open refresh ends in a few seconds there (open an
    analytics page and read the `market_data.open_refresh` line: `requestCount`, `durationMs`,
    `rateLimited`). How the request answers while a session is open is also unverified
    (docs/PLAN.md "WP30", "Known limits").
