# Snowball Analytics exports

`scripts/import-snowball.ts` loads one account from a Snowball Analytics portfolio export. It is
a command-line loader run on the host; the app has no upload for these files. The parser is
`src/lib/import/snowball.ts` (pure: no database, network, or logging), the work after parsing
(ledger check, store, stage, commit) is `src/lib/import/snowball-load.ts`, and the cash legs of
a pension's switches and charges come from `src/lib/import/internal-cash.ts`.

## What an export is good for, and what it lacks

Snowball is a portfolio tracker. Its export (one CSV per portfolio, columns `Event, Date,
Symbol, Price, Quantity, Currency, FeeTax, Exchange, FeeCurrency, DoNotAdjustCash, Note`) lists
the trades, dividends, and splits someone recorded in it, which makes it useful for the years a
broker's own files no longer reach, or for an account whose broker offers no usable export.

It is weaker evidence than a broker statement, and the importer is built around what it lacks:

- **No cash record.** Snowball's cash rows (`CASH_IN`, `CASH_OUT`) are whatever was typed in and
  do not mirror the broker's cash, so they are held out (`CASH_ROW`) and the account is treated
  as a source without a cash record (AGENTS.md "Acquisitions Without A Cash Record"): every
  purchase is funded by a `DEPOSIT` of its cost, and every sale's proceeds and every dividend
  leave in a `WITHDRAWAL`. The account never holds cash.
- **Dates only.** Rows are dated to the day; rows of one day keep the file's order (noon UTC plus
  one second per ledger row).
- **Prices as recorded.** A trade's price is the one Snowball recorded for that day, which may
  carry rounding noise; cash amounts are rounded to the penny.
- **No account identifiers**, and shares are named by symbol and exchange (funds by ISIN). The
  profile supplies the account and any FIGI or name the file lacks.
- **Dividends on shares it never bought.** A dividend on a symbol the file has no purchase of
  before that day is held out (`DIVIDEND_WITHOUT_HOLDING`) unless the profile keeps them.

Custom prices and holding settings (`CUSTOM_HOLDING_PRICE`, `CUSTOM_HOLDING_SETTINGS`) are not
ledger events and are held out; a fund's name is taken from its holding settings. A split on
nothing held is held out (`SPLIT_WITHOUT_HOLDING`). An event the reader does not know stops the
file. Nothing is dropped silently: every row held out is counted with its reason, and listed in
the raw payload's metadata.

## The profile

A JSON file per account, in the predecessor's format (a profile written for it keeps working,
except that `institutionSlug` must be one of the catalogue's). A synthetic example of a pension
whose own statements are loaded up to the end of January 2024:

```json
{
  "account": {
    "institutionSlug": "aviva_mymoney",
    "institutionName": "Aviva",
    "durableKey": "workplace-pension",
    "name": "Workplace pension",
    "accountType": "PENSION",
    "currency": "GBP"
  },
  "instruments": {
    "GB00B0000018": { "name": "Example Old Fund" },
    "GB00B0000026": { "name": "Example Global Fund", "figi": "BBG000TEST01" }
  },
  "supersededThrough": "2024-01-31",
  "internalCash": {
    "switches": [
      {
        "note": "Moved out of the old fund",
        "trades": [
          { "date": "2024-03-04", "fund": "GB00B0000018", "side": "SELL", "value": "2200.00" },
          { "date": "2024-03-05", "fund": "GB00B0000026", "side": "BUY", "value": "2200.00" }
        ]
      }
    ],
    "chargeSalesUpTo": "25.00"
  }
}
```

| Field | What it is |
|---|---|
| `account` | The ledger account. `institutionSlug` must be in the institution catalogue (`src/lib/ledger/institutions.ts`: `schwab`, `hargreaves_lansdown`, `aviva_mymoney`, `ibkr`, `trading212`, `fidelity_netbenefits`, `legal_and_general`, `manual`); an import never adds to the catalogue. `institutionName` is accepted and not used; the catalogue's name is shown. `durableKey` is part of every row's identity: never change it once rows are loaded. `accountType` is one of `ISA`, `GIA`, `PENSION`, `EQUITY_COMP`, `OTHER`. |
| `instruments` | By the export's `Symbol` value: an optional `figi` (twelve upper-case letters and digits) and `name`. These become shared catalogue rows, so they must have the shapes `src/lib/ledger/identifiers.ts` requires. |
| `supersededFrom` | Holds out every row dated on or after this day (`SUPERSEDED`): the broker's own statement covers the account from then on and is loaded by its own importer. |
| `supersededThrough` | Holds out every row dated on or before this day (`SUPERSEDED`): the broker's own statements cover the account up to then, and this file supplies only what came after. |
| `keepDividendsWithoutHolding` | `true` imports dividends on shares the file never recorded buying, for an account whose holder says the income was real although the export has no record of the shares that paid it. |
| `internalCash` | For an account that pays nothing out (a pension); see below. |

A field the format does not know refuses the profile. A profile describes a real account, so keep
it with the export in the git-ignored `exports/` directory, never in the repository.

## The cutoffs

A Snowball export usually overlaps a broker's own files, and the ledger must not hold both. The
cutoffs split the account's history by date: the broker's statements for their period, Snowball
for the rest. A row's id and time depend only on its own date and facts, so the rows kept are
exactly the rows a whole-file import would write for those days; moving a cutoff later only holds
more rows out.

With `supersededThrough`, the rows held out still count towards what the file holds: a sale
after the cutoff of shares bought before it is not oversold, and a later dividend has its
holding. The positions the script prints are the file's own, across the cutoff.

## Internal cash: switches and charge sales

In a pension no money leaves the plan, so two kinds of trade must not be recorded as money out
and back in:

- **A switch.** Units of one fund are sold and the proceeds buy other funds. The profile names
  each switch trade by trade (`date`, `fund` as the export's `Symbol`, `side`, and `value`, the
  trade's cash value to the penny); the sales and the purchases of one switch must be equal. A
  named trade gets no `DEPOSIT` or `WITHDRAWAL`: the sale's proceeds stay as cash and pay for the
  purchases. A named trade the file does not import stops the import.
- **A charge sale.** Units are sold to pay the provider's charge. With `chargeSalesUpTo`, every
  sale that is in no named switch is taken to pay a charge: the `SELL` is followed by a `FEE`
  for its proceeds, not a `WITHDRAWAL`. A sale larger than `chargeSalesUpTo` that is in no named
  switch stops the import, rather than being guessed at; name its switch or raise the limit.

Purchases outside a switch are still contributions (a `DEPOSIT` then the `BUY`). Without
`internalCash`, every trade follows the plain rule above.

## Running it

```bash
# Offline: the profile and the file, no database.
npx tsx scripts/import-snowball.ts --file exports/snowball/pension.csv --profile exports/snowball/pension.json

# Also against a user's ledger, read-only (unlocks the vault: PORTFOLYTICS_PASSWORD or a prompt).
npx tsx scripts/import-snowball.ts --file ... --profile ... --user you@example.com

# Commit, then rebuild the valuation.
npx tsx scripts/import-snowball.ts --file ... --profile ... --user you@example.com --commit
```

The check prints the ledger rows by type, the rows held out by reason, the instruments it would
find or create, the positions the file ends with, and any row that leaves a negative quantity.
A re-run with the same or a newer export imports only rows the ledger does not have. The commit
runs the ledger check again in its own transaction and requires every row to be new or an exact
duplicate of a stored row; if the ledger changed since the check, nothing is written and the
script says so. An export is "nothing new", and stores nothing, only when every one of its rows
is already in the ledger exactly. Undo with
`scripts/rollback-import-batch.ts`, newest batch first.

## What is checked

The loader refuses to go further (and with `--commit` writes nothing) unless all of these hold:

- **The profile fits.** Its keys are known and its institution is in the catalogue.
- **The file reads.** Known events only, `YYYY-MM-DD HH:MM:SS` dates, currency codes, plain
  decimals of at most twelve places, positive quantities, fees in the trade's currency, and
  instrument identities of the shapes `src/lib/ledger/identifiers.ts` requires (an ISIN's check
  digit must agree, a symbol must be a ticker, a name a security name). Nothing is repaired.
- **The internal cash fits.** Every switch balances and every named trade is in the file; no sale
  above `chargeSalesUpTo` is outside a switch.
- **No cash is left.** The rows' amounts sum to zero.
- **The ledger agrees** (with `--user`). The stored account matches the profile, every instrument
  resolves to one catalogue instrument or none, and no row conflicts with a stored one.

## What is stored

With `--commit`, the export is stored verbatim, sealed, as the batch's raw payload before any of
its rows is written, with the profile and the rows held out in its metadata. The batch is one
ordinary import batch: it shows on the Imports page and rolls back like any other.
