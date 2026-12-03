# Contributing

Portfolytics is a portfolio tracker its author built for their own accounts and then opened
up. The importers cover the brokers the author uses; yours may export something slightly
different, or not be covered at all. Fixes and new importers for your own accounts are the
most useful contributions.

Read `AGENTS.md` first. It is written for coding agents, but it is also the shortest accurate
description of the rules this codebase holds itself to, and a change that breaks one will not
be merged.

## The rule that matters most: no real data

Never put real financial data in an issue, a pull request, a test, a fixture, a commit
message, or a doc: no rows from a real statement, no real account or plan numbers, balances,
names, or email addresses. This repository is public.

When your statement breaks an importer, reproduce the problem with a **synthetic** file: keep
the layout that matters (the header, the odd row, the section the reader trips over) and
invent every value. A good report says "a row shaped like this is read as that, and it should
be the other", with the invented row attached.

## Setting up

`README.md` "Local development" has the commands. In short: Node 24, Docker for the two local
Postgres databases, `npm ci`, and no secrets or accounts with anyone.

## Before you open a pull request

```bash
npm run typecheck
npm run lint
npm test
docker compose -p portfolytics up -d --wait postgres-test
npm run test:integration        # for anything touching the database, the vault, or imports
npm run build                   # for anything touching the build or deployment
```

CI runs the same checks.

## Fixing or adding an importer

There are two kinds, and `docs/importers/` has a guide for each importer that exists.

- **Upload formats** (`src/lib/import/formats/`) read a file the broker exports and need
  nothing else, so they work in the app's Imports page. A format is a pure function from the
  file's text to rows, held-out rows with reasons, and, where the file states its own totals,
  a self-check. Start from the format closest to yours.
- **Script importers** (`scripts/import-*.ts`) are for sources that cannot be read without
  facts the file lacks: fund names, an opening balance, which of two accounts a row belongs
  to. Those facts go in a profile the account holder writes once and keeps out of the
  repository.

Whichever kind, these hold (they are spelled out in `AGENTS.md` "Important Invariants"):

- **Never repair a row.** A sign that contradicts the action, a currency you cannot tell, an
  ambiguous date, a row that does not line up with its header: hold the row out with a reason
  the user can read, or refuse the file. A wrong ledger row is worse than a missing one.
- **Exact decimals.** Money and quantities are `Decimal`, never JavaScript numbers.
- **Check the file against itself** wherever it states totals, an ending balance, or
  positions. That check is what lets someone trust an import without reading every row.
- **Stable row identity.** Importing the same file twice must add nothing, and a newer export
  that overlaps an older one must add only what is new.
- **Raw first.** The exact input is stored before any row derived from it.
- **Tests come with it,** on synthetic input: the ordinary rows, each kind of row you hold
  out, and the self-check failing when a row is removed.

## Anything touching private data

`docs/PRIVACY_MODEL.md` binds every change. Private tables are read and written only through
`src/lib/vault/`; a decrypted value never reaches a log, a URL, or an outbound request; a new
schema field is private unless there is a recorded reason for it not to be. The guardrail
tests (`vault-at-rest`, `vault-tamper`, `log-canary`, the manifest test) fail when something
new is unclassified or undriven. Make them pass by classifying and driving the new thing, not
by loosening them.

## Scope

Not planned, and unlikely to be merged: live broker connections that need a user's own API
keys, anything that sends more than identifiers and dates to a third party, and features that
need the server to read a user's data while they are signed out.

## Licence

MIT. By contributing you agree that your contribution is licensed under it.
