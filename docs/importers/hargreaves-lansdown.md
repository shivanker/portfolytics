# Hargreaves Lansdown transaction history

`scripts/import-hargreaves.ts` loads a Hargreaves Lansdown account (for example a Stocks &
Shares ISA) from the transaction history its site downloads. The library is
`src/lib/import/hargreaves.ts` (pure: the profile, the file reader, and the ledger rows) and
`src/lib/import/hargreaves-loader.ts` (the ledger check and the commit).

## Which file to download

On the account's page, open the transaction history, choose the widest period the site
allows, and download it as CSV. The file is called something like
`portfolio-summary_<from>_to_<to>.csv` and starts with a few heading lines ("Portfolio
Summary", the client name and number, "Valuation as at") above the columns:

```
Trade date,Settle date,Reference,Description,Unit cost (p),Quantity,Value (£)
```

The file is Latin-1 (its pound sign is not valid UTF-8); the script reads it as such and stores
that exact text. When the history covers more than the site lets you download at once, download
consecutive periods and pass every file each time: they may overlap, and a row two files share
is loaded once, but only when both copies state the same thing. A deal reference that two files
give different dates, settlement, fund, units, price, value, or charge stops the import, and so
does a cash row whose copies differ in their settlement date; a deal reference repeated within
one file is a problem too.

Each row becomes one ledger row with the history's own cash:

| Reference | Description | Ledger row |
|---|---|---|
| `B<digits>` | `<fund> <units> @ <pence>` | `BUY` on the trade date |
| `S<digits>` | `<fund> [Fee Sale - ]<units> @ <pence>` | `SELL` on the trade date |
| `MANAGE FEE` | the platform fee | `FEE` |
| `INTEREST` | `Interest From ... TO ...` | `INTEREST` |
| `URI<SEDOL>` | `Unit Rebate Re-Investment <fund> (` | `DIVIDEND` on the fund (a rebate of the fund's charge paid in cash; the purchase made with it is its own `B` row) |

Prices are in pence and values in pounds. When a deal's value is worse than units times price
by exactly a dealing charge in force on the trade date (from the profile), the charge is the
row's fee and the amount stays the history's value. Any other difference, any reference this
reader does not know, a fund missing from the profile, a sign that contradicts the deal, or a
units or price figure the ledger cannot store exactly (more than twelve decimal places) is a
problem that stops the import; nothing is skipped or repaired. The value column must be headed
`Value (£)`: a file headed in another currency (`Value ($)`) gives no rows. A figure's thousands
must be grouped in threes (`1,234.50`); `1,2.00` or `12,34.00` is not a figure. Nothing is a deposit or a
withdrawal unless the history says so.

## The profile

The profile is a JSON file you write once per account and update with each newer export. Its
format is the one the predecessor's importer read, so an existing profile keeps working as long
as it names the catalogue's institution, `hargreaves_lansdown`. A synthetic example:

```json
{
  "account": {
    "institutionSlug": "hargreaves_lansdown",
    "institutionName": "Hargreaves Lansdown",
    "durableKey": "isa",
    "name": "Example ISA",
    "accountType": "ISA",
    "currency": "GBP"
  },
  "clientNumber": "1234500",
  "funds": {
    "GB00AAAAAAA6": { "name": "Alpha Index C Acc", "statementNames": ["Alpha Index Fund Class C - Accumulation (GBP)"] },
    "GB00BBBBBBB2": { "name": "Beta Bond Z Acc", "statementNames": ["Beta Bond Fund Class Z - Accumulation (GBP)"] }
  },
  "dealingCharges": [{ "from": "2025-06-01", "amount": "1.95" }],
  "opening": {
    "date": "2025-01-06",
    "evidence": "units from the account's valuation page on the opening date",
    "holdings": [
      { "isin": "GB00AAAAAAA6", "units": "100", "pricePence": "250", "priceSource": "the fund's published price that day" },
      { "isin": "GB00BBBBBBB2", "units": "50", "pricePence": "400", "priceSource": "the fund's published price that day" }
    ]
  },
  "closing": {
    "date": "2025-03-05",
    "cash": "18.70",
    "evidence": "the account's valuation page, read the day the history was downloaded",
    "holdings": [
      { "isin": "GB00AAAAAAA6", "units": "60" },
      { "isin": "GB00BBBBBBB2", "units": "70" }
    ]
  }
}
```

- `account`: the ledger account. Its key is `hargreaves_lansdown:<durableKey>`. `institutionName`
  is accepted and ignored (the name comes from the institution catalogue, to which an import never
  adds). `currency` must be `GBP`.
- `clientNumber`: the number in the files' heading. A file of another client stops the import.
  It prefixes every row's external id, so keep it the same for the life of the account.
- `funds`: every fund the history or the opening names, keyed by ISIN (the check digit must agree),
  with the name the ledger shows (at most 120 printable characters), every spelling the history's
  descriptions use for it, and an optional FIGI. A rebate row names its fund by SEDOL, which is
  read from a GB ISIN.
- `dealingCharges`: the charge per fund deal, each from the date it came into force.
- `opening`: what the account held when the first file begins (see below). Optional when the
  first file starts from an empty account.
- `closing`: the units and cash the broker shows on a date on or after the last row.

Every amount is a decimal string with at most twelve places.

## Opening and closing

**Opening.** A history file shows movements, not what the account already held. The opening
states those holdings, and under the rule for shares that arrive without a cash record
(AGENTS.md "Acquisitions Without A Cash Record") it becomes one `DEPOSIT` of their value
followed by one `BUY` of each fund, all on the opening date, at that day's price in pence, which
the profile supplies along with where it came from. Each purchase's value is exactly units
times price (no broker amount stands behind it to round it to); the deposit is their sum. A
value with more than twelve decimal places is refused rather than rounded. The opening must not be dated after the first row.

**Closing.** The opening plus every row must equal the closing's units for every fund and its
cash, no fund may go below zero on the way, and no day may end with cash below zero. This is the
check that the files are complete: a missing file, a fund the opening lacks, or a wrong opening
shows up here. The import refuses while it fails.

## What is checked, and how to run it

```bash
# Offline: the files against themselves and the profile. No database.
npx tsx scripts/import-hargreaves.ts --profile profile.json --file first.csv --file second.csv

# Also against the ledger, read-only.
npx tsx scripts/import-hargreaves.ts --profile profile.json --file first.csv --file second.csv --user <email>

# Commit.
npx tsx scripts/import-hargreaves.ts --profile profile.json --file first.csv --file second.csv --user <email> --commit
```

`--user` unlocks the user's vault with `PORTFOLYTICS_PASSWORD` (or a prompt), or with
`--recovery-code`. Against the ledger the script refuses when:

- the account is stored with another name, currency, or wrapper type than the profile's;
- the account already has rows of another source (any row whose external id this importer did
  not write) dated on or before the closing date; roll their batch back first;
- the account holds a row this importer wrote for the client, dated within a file's period (its
  first to its last trade date) or belonging to the opening, that this run does not write. A
  file lists every movement of its period, and a cash row's identity includes its value, so a
  corrected export (or a changed opening) writes its corrected row as a new one, and the earlier
  row would stay beside it. The script names the batch to roll back; roll it back, then load the
  corrected file. A known limit: a file's period starts at its first trade date, so a history
  whose first row's date is corrected to a later date starts its period later, and rows of the
  earlier file dated before the new start are not checked; roll back the earlier batch first,
  then load the corrected file;
- a fund's identity contradicts the instrument catalogue;
- a row conflicts with the ledger (the same identity with different economic fields).

With `--commit` it stores the profile's text (for the opening) and each file's exact text as raw
payloads before anything else, then stages one batch for the opening and one per file, oldest
first, each holding only that file's rows, and commits them all in one transaction: the ledger
check runs again inside it, and every row must still be new or an exact duplicate. If anything
changed since the check, nothing is written (no file's rows, not even the opening), the staged
batches and stored files are discarded, and the script says so. A batch is skipped, storing
nothing, only when every one of its rows is already in the ledger exactly. It then compares the ledger's units and cash for the account, up to the
closing date, with the closing, and fails loudly if they differ (the script exits non-zero; the
batches stand). The valuation is rebuilt after a commit. The batches a run stages belong to that run: the Imports page cannot commit one on its own (it says so), only discard it, so a run stopped between staging and commit never leaves one file committed without the others.

Undo with `scripts/rollback-import-batch.ts --user <email> --batch <id> --commit`, newest batch
first.

## Keeping the account current

1. Download a newer history that overlaps the last one (or covers from the start).
2. On the same day, read the units of every fund and the cash off the account's valuation page.
3. In the profile, replace `closing` with those figures and that date. Add any new fund to
   `funds` and any new dealing charge to `dealingCharges`. Leave `opening` as it is.
4. Run the script with every history file, first offline, then with `--user`, then `--commit`.
   Rows the ledger already has are recognised and skipped; only the newer rows are added.

A row's identity is its deal reference (`B…`, `S…`) or, for a cash row, its date, kind,
reference, value, and its count among identical rows that day. Its time is its trade date, a
fixed block of minutes for its kind, and that same count in seconds (a deal's count is always
the first), never its place in the file. So a newer export that adds rows to a day already
loaded, or lists them in another order, changes neither the identity nor the time of a row
already in the ledger.
