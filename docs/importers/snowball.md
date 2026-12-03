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
- **Dates only.** Rows are dated to the day (the time Snowball prints, usually midnight, only
  orders them). A day's rows are put in a fixed order that does not depend on the file's: the
  printed time, then dividends before purchases before sales before splits, then the row's own
  facts. Each row then owns three seconds after noon UTC by its place in that order: the cash leg
  before the trade (a deposit), the trade, and the cash leg after it (a withdrawal or a fee). So a
  trade keeps its time whichever cash rule applies and whichever rows of its day are held out.
- **Prices as recorded.** A trade's price is the one Snowball recorded for that day, which may
  carry rounding noise; cash amounts are rounded to the penny.
- **No account identifiers**, and shares are named by symbol and exchange (funds by ISIN). The
  profile supplies the account and any FIGI or name the file lacks. Holdings are kept per listing
  (the ISIN, or the symbol, exchange, and currency together), so the same ticker on two exchanges
  is two holdings.
- **Amounts in a currency's main unit.** A row in `GBp` or `GBX` (pence) is refused rather than
  converted or taken as pounds. A blank `FeeCurrency` is the trade's currency, as Snowball's
  import format defines it ([help.snowball-analytics.com/import-custom](https://help.snowball-analytics.com/import-custom));
  a fee in any other currency is refused.
- **Fees stated, if only as 0.** The same format marks `FeeTax` as required and gives a blank no
  meaning, so a `BUY`, `SELL`, or `DIVIDEND` with a blank `FeeTax` stops the file rather than being
  read as zero. Rows whose fee writes nothing (cash rows, custom prices and settings) may leave it
  blank.
- **Dividends on shares it never bought.** A dividend on a listing the file has no purchase of
  on an earlier day is held out (`DIVIDEND_WITHOUT_HOLDING`) unless the profile keeps them. A
  purchase on the dividend's own day does not count, whichever the file lists first: the shares
  bought that day did not earn it.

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
    "GB00B0000026": { "name": "Example Global Fund", "figi": "BBG000TST004" }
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
| `instruments` | By the export's `Symbol` value: an optional `figi` (twelve upper-case letters and digits whose check digit agrees) and `name`. These become shared catalogue rows, so they must have the shapes `src/lib/ledger/identifiers.ts` requires. |
| `supersededFrom` | Holds out every row dated on or after this day (`SUPERSEDED`): the broker's own statement covers the account from then on and is loaded by its own importer. |
| `supersededThrough` | Holds out every row dated on or before this day (`SUPERSEDED`): the broker's own statements cover the account up to then, and this file supplies only what came after. |
| `keepDividendsWithoutHolding` | `true` imports dividends on shares the file never recorded buying, for an account whose holder says the income was real although the export has no record of the shares that paid it. |
| `internalCash` | For an account that pays nothing out; `accountType` must then be `PENSION`. See below. |

Both cutoffs must be real `YYYY-MM-DD` dates, and `supersededFrom` must be after
`supersededThrough`. A field the format does not know refuses the profile. A profile describes a real account, so keep
it with the export in the git-ignored `exports/` directory, never in the repository.

## The cutoffs

A Snowball export usually overlaps a broker's own files, and the ledger must not hold both. The
cutoffs split the account's history by date: the broker's statements for their period, Snowball
for the rest. A row's id and time depend only on its own day and facts, so the rows kept are
exactly the rows a whole-file import would write for those days.

With `supersededThrough`, the rows held out still count towards what the file holds: a sale
after the cutoff of shares bought before it is not oversold, and a later dividend has its
holding. Those rows are read as strictly as rows that are imported (an event the reader does not
know stops the file there too). The positions the script prints are the file's own, across the
cutoff, and so are the positions at the handoff.

With `--user`, the loader checks the cutoffs against the ledger:

- **The handoff.** At `supersededThrough`, what the file holds of each instrument must be what
  the ledger holds in the account from its other sources (the broker's statements), to the unit.
  An instrument the file holds and the ledger never has, or one the ledger holds and the file
  never mentions, is a problem too. An account that does not exist yet cannot take over shares,
  so a file that holds any at the handoff is refused until the statements are loaded.
- **One source per period.** A row of another source in the account dated inside the file's
  period (after `supersededThrough`, before `supersededFrom`) refuses the file: it would be the
  same event twice. Move the cutoff, or roll the other batch back.

## Identity, re-runs, and rollback

A row's id is `snowball:<institutionSlug>:<durableKey>:<facts>:<occurrence>:<leg>`, where the
facts are the row's day, symbol, exchange, currency, event, price, quantity, and fee, and the
occurrence counts identical rows of one day (1, 2, ...). The leg is `deposit`, `buy`, `sell`,
`withdrawal`, `fee`, `dividend`, or `split`. Neither the file's order nor which other rows a run
loads changes a row's id or time.

Earlier versions built the facts from the day, symbol, event, price, quantity, and fee alone,
numbered identical rows in file order, and gave a day's rows consecutive seconds in file order.
Rows loaded by those versions do not have today's ids or times: roll their batches back and load
the file again.

A re-run with the same export, cutoffs, and cash rule writes nothing. A re-run that would write
any row differently (a tighter cutoff, a corrected export, a changed `internalCash`) is refused
while the earlier rows stand: the loader lists the Snowball rows of the account this run would not
write and the batches they came from. Roll those back with `scripts/rollback-import-batch.ts`,
newest first, then load again. A newer export that only adds rows loads just the new ones.

## Internal cash: switches and charge sales

In a pension no money leaves the plan, so two kinds of trade must not be recorded as money out
and back in:

- **A switch.** Units of one fund are sold and the proceeds buy other funds. The profile names
  each switch trade by trade (`date`, a real day; `fund` as the export's `Symbol`; `side`; and
  `value`, the trade's positive cash value in pounds and pence); the sales and the purchases of
  one switch must be equal. A named trade gets no `DEPOSIT` or `WITHDRAWAL`: the sale's proceeds
  stay as cash and pay for the purchases. A named trade the file does not import stops the
  import, so a switch is never written by halves.
- **A charge sale.** Units are sold to pay the provider's charge. `chargeSalesUpTo` is required:
  every sale that is in no named switch is taken to pay a charge, so the `SELL` is followed by a
  `FEE` for its proceeds, not a `WITHDRAWAL`. A sale larger than `chargeSalesUpTo` that is in no
  named switch stops the import, rather than being guessed at; name its switch or raise the limit.

Switch values and the limit are in the account's currency. A purchase in another currency is a
contribution; a sale in another currency stops the import, since it can neither be placed in a
switch nor compared with the limit. Purchases outside a switch are still contributions (a
`DEPOSIT` then the `BUY`). Without `internalCash`, every trade follows the plain rule above.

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
find or create, the positions the file ends with (by symbol and exchange), the cash left in each
currency, and any row that leaves a negative quantity. Re-runs are described above. The commit
runs the ledger check again in its own transaction and requires every row to be new or an exact
duplicate of a stored row; if the ledger changed since the check, nothing is written and the
script says so. An export is "nothing new", and stores nothing, only when every one of its rows
is already in the ledger exactly. Undo with
`scripts/rollback-import-batch.ts`, newest batch first.

## What is checked

The loader refuses to go further (and with `--commit` writes nothing) unless all of these hold:

- **The profile fits.** Its keys are known, its institution is in the catalogue, its dates are
  real, and `internalCash` is only on a pension.
- **The file reads.** Known events only; `YYYY-MM-DD HH:MM:SS` dates that are real days and
  times; currency codes, with pence refused; plain decimals of at most twelve places; a positive
  price and quantity on every trade and a positive ratio on every split; fees that are stated, not
  negative, and in the trade's currency; a purchase whose cost, rounded to the penny, is more than
  nothing, and a sale whose proceeds after fees are; and instrument identities as the shared
  catalogue's own write check (`checkInstrumentIdentity` in `src/lib/ledger/identifiers.ts`)
  accepts them: an ISIN's check digit must agree, a symbol must be a ticker, a name a security
  name, and an exchange an exchange code (upper-case letters and digits in parts joined by `.`,
  `-`, or `_`, at most 24 characters). An exchange with a space, such as `NYSE ARCA`, is refused
  here, offline, rather than when the commit would create the instrument: write it as the
  catalogue does (`NYSEARCA`) in the export. A Snowball export is a file the account holder keeps
  by hand already, so editing that cell is part of keeping it; the importer never rewrites it.
  The exchange as written is part of a row's identity, so once rows are loaded keep the spelling:
  a row whose exchange is respelled is a new row, and the run refuses while the old one stands. The values checked are
  the values passed on, trimmed as checked. Line numbers in messages are the file's physical
  lines, counting blank lines and notes that span lines. Nothing is repaired.
- **Every figure can be stored exactly.** Each amount, quantity, price, fee, and tax the rows
  would carry, including a split's added shares, has at most twelve decimal places and fewer than
  twenty-five integer digits (`src/lib/import/storable.ts`), checked before anything is stored.
  Products (a purchase's cost, a sale's proceeds, a split's added shares) are computed exactly,
  at enough precision for both cells, before they are checked or rounded to the penny.
- **The internal cash fits.** Every switch balances and every named trade is in the file; no sale
  above `chargeSalesUpTo` is outside a switch.
- **No cash is left** in any currency: the rows' amounts sum to zero per currency.
- **The ledger agrees** (with `--user`). The stored account matches the profile; the handoff and
  the period agree with the account's other sources; no Snowball row of an earlier run would be
  left standing; every instrument resolves to one catalogue instrument or none; and no row
  conflicts with a stored one.

## Known limits

- **A day that gains a row can move its other rows' times.** A row's slot is its place among all
  the rows of its day in the fixed order above, held-out rows included. A newer export that adds a
  row to a day already loaded, sorting before some of that day's rows (an earlier printed time, an
  event ranked earlier, or smaller facts), moves those rows' slots: their ids stay the same, but
  their times differ from the stored ones, and the run reports them as conflicts and writes
  nothing. Roll back the batch that loaded that day and load the newer export whole. Deriving a
  row's time from its own event alone would give loaded rows new times, so it waits for a
  deliberate re-load.
- **One export per account.** The loader refuses a second Snowball export into an account that
  already holds Snowball rows of another export: every Snowball row of the account that this run
  would not write is taken to be stale (a moved cutoff, a changed cash rule, a corrected export).
  The rows carry no mark of which export they came from, and a row's identity is the account and
  the row's own facts, so two exports with an identical trade on the same day would give it one
  identity and load it once. Splitting the exports into two accounts (two `durableKey`s) works
  today; loading two into one account needs export-scoped identities.

- **An exchange written with a space is refused** (see "What is checked"). The importer does not
  close the space up itself, because the exchange as written is part of the row's identity and
  the export is the account holder's own record: they edit the cell once, before the first load.

## What is stored

With `--commit`, the export is stored verbatim, sealed, as the batch's raw payload before any of
its rows is written, with the profile and the rows held out in its metadata. The batch is one
ordinary import batch: it shows on the Imports page and rolls back like any other.
