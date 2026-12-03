# A broker's positions and cash from a file

`scripts/record-broker-snapshot.ts` records what a broker shows for an account (its positions
and cash) as reconciliation evidence. The library is `src/lib/ledger/broker-snapshot-file.ts`,
over the app's manual evidence path (`src/lib/ledger/manual-snapshots.ts`).

## When to use it

For an account whose source states no positions or cash: a transaction export without a
holdings section, a pension statement, an employee share plan. Read the figures off the
broker's site on one day and write them into the file. Reconciliation then compares the ledger
with them, which is how a missing or mis-read transaction shows up.

Evidence never changes the ledger. It is a check on the ledger, not a source of rows; to fix a
difference, import the missing transactions or a correction batch.

## The file

```json
{
  "asOf": "2026-01-15T09:30:00Z",
  "note": "read off the broker's holdings page",
  "positions": [
    { "isin": "GB00AAAAAAA6", "quantity": "120.5", "marketValue": "1234.56", "currency": "GBP" },
    { "figi": "BBG000000AB1", "quantity": "10", "note": "held in the plan's share account" },
    { "symbol": "EXMPL", "quantity": "3" }
  ],
  "cashBalances": [{ "currency": "GBP", "balance": "10.00" }]
}
```

- `asOf`: when the figures were read, an ISO 8601 date and time with its offset (`Z` or
  `+01:00`), at most five minutes in the future.
- `positions`: every position the broker shows. Each names its instrument by exactly one of
  `isin` (the check digit must agree), `figi` (twelve upper-case letters and digits), `symbol` (a
  ticker), or `instrumentId` (the catalogue id, as the app's form sends). `quantity` is an exact
  decimal string; `marketValue` is optional and needs its `currency`. An instrument may appear
  once.
- `cashBalances`: every cash balance, one per currency.
- A `currency` is an upper-case ISO code (`GBP`, `USD`), taken exactly as written. Pence are given
  as pounds: a balance of 125p is `{ "currency": "GBP", "balance": "1.25" }`. `GBp`, `gbp`, and
  any other lower-case form are refused, so a figure in pence can never be read as pounds.
- The file may be at most 1,000,000 bytes, as in the app; the offline check refuses a larger one.
- `note`, on the document or on a position: optional free text of at most 2,000 characters for
  your own record. It is kept with the file's text, sealed, and used nowhere else.

Each list that is present is taken as complete: a holding the ledger has and the list lacks is
compared against zero. Either list may be left out (at least one must be present), and that
domain is then not compared. Every decimal has at most twelve places. Unknown fields are
refused.

A position must name an instrument the user has traded or already recorded evidence for. The
evidence path does not take an instrument the ledger has never held, so a position the broker
shows and the ledger has never heard of is refused, not recorded; import its transactions first.
A symbol (or ISIN) that names more than one of the user's instruments is refused too; name it by
its FIGI or ISIN instead. An ISIN, FIGI, or symbol is found as the importers find it: by the
instrument's own field or by an alias the catalogue holds for it.

## Running it

```bash
# The file's format only. No database.
npx tsx scripts/record-broker-snapshot.ts --file snapshot.json

# The broker's figures beside the ledger's for the account as of the file's asOf, read-only.
npx tsx scripts/record-broker-snapshot.ts --file snapshot.json --user <email> --account <institution slug>:<durable key>

# Record it.
npx tsx scripts/record-broker-snapshot.ts --file snapshot.json --user <email> --account <institution slug>:<durable key> --commit
```

The ledger side of the comparison is the account as the broker saw it: the holdings and cash of
the account's rows dated up to the end of `asOf`'s day (UTC), so a trade on a later day is not
reported as a difference. It is the day and not the minute because a row from a source that
gives only a date carries a nominal time of day, and the broker's page already shows it. Read
the figures when the day's trading in the account is done, or the day before a trade.

`--account` is the ledger account key, for example `hargreaves_lansdown:isa`. `--user` unlocks the
user's vault with `PORTFOLYTICS_PASSWORD` (or a prompt), or with `--recovery-code`.

With `--commit` the file goes through the same path as the app's manual evidence form: its exact
text is stored as a raw payload first, then one complete set per list it has is stored as broker
evidence for the account. The next reconciliation run compares the ledger with it; the newest
complete set per account and domain wins.
