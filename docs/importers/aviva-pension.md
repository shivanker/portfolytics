# Aviva workplace pension: yearly statements

`scripts/import-aviva-statements.ts` loads an Aviva workplace pension (MyMoney) into the
ledger from the plan's yearly statements. It is a command-line loader run on the host; the app
has no upload for these files. The parser is `src/lib/import/aviva-statement.ts` (pure: no
database, network, or logging), the work after parsing is `src/lib/import/aviva-statement-load.ts`,
and `src/lib/import/pdf-text.ts` turns a PDF into text.

## Which document

The yearly statement ("Here's your pension update" or "Yearly statement for your Flexible
Retirement Account"), one PDF per plan year, 1 February to 31 January. You need every one since
the plan opened; they are among the plan's documents in Aviva's online account. Two layouts are read: the
older one (a running balance column, no pound signs in the rows, a fund-range column in the
holdings table) and the newer one (pound signs, "this year" in the summary labels, the last rows
of the previous year repeated at the top).

A statement is the plan's complete record for its year: contributions, transfers in, the cash
account, charges, interest, and every buy and sell, with each fund's ISIN. So the plan has a
real cash record, and the rule for acquisitions without one (AGENTS.md) does not apply:

| Statement row                    | Ledger row                                         |
| -------------------------------- | -------------------------------------------------- |
| Employer Regular contribution    | `DEPOSIT`                                          |
| Transfer In                      | `DEPOSIT`                                          |
| Aviva annual management charge   | `FEE`                                              |
| Interest                         | `INTEREST`                                         |
| BUY / SELL in the trade table    | `BUY` / `SELL` on the day it was priced, at the statement's unit price |
| Buy, Buying GBP, Sell cash rows  | none: the cash side of the trades, used to check them |

Trades carry the day they were priced; Aviva posts their cash a few days later, so the ledger's
cash can differ from Aviva's by an unsettled trade for a few days inside a year. At each
statement's end they agree. Within one day the rows come in a fixed order whatever order the
statement prints them in: contributions and transfers in, then interest, sales, purchases, and
charges, so money that arrives on the day a fund is bought is in the account before the
purchase.

## `pdftotext`

A PDF is read with poppler's `pdftotext -layout` (Debian and Ubuntu: `apt install
poppler-utils`; macOS: `brew install poppler`), which keeps each table row on one line. When it
is missing the loader stops with "pdftotext is not installed; install poppler-utils to read PDF
statements". The PDF is read once: those bytes are hashed for the record and given to
`pdftotext` on its standard input, so the text always comes from the file the hash names and a
file name that begins with a dash is never read as an option. A run that fails, takes more than
a minute, or writes more than 16 MiB of text stops the loader, and so does a PDF over 32 MiB or
a text file over 16 MiB. A `.txt` file is taken to be that command's output, so the text can be made on
another machine (`pdftotext -layout statement.pdf statement.txt`) and passed instead of the PDF.
Only this loader (and the trade-confirmation loader) uses `pdftotext`; the app never does, and
its hosting has no such program.

## The profile

A JSON file that names the ledger account and the plan and gives every fund a full name (the
statement abbreviates and wraps fund names). Its format is the predecessor's, so a profile
written for it keeps working, except that `institutionSlug` must be `aviva_mymoney`, the
catalogue's Aviva institution (`src/lib/ledger/institutions.ts`). A synthetic example:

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
  "planNumber": "AB1234567",
  "funds": {
    "GB00AAAAAAA6": { "name": "Example Managed Fund" },
    "GB00BBBBBBB2": { "name": "Example Global Equity Fund", "statementNames": ["Av MyM Example Global"] }
  }
}
```

- `planNumber` names the plan without a suffix (`AB1234567`). The older layout prints a suffix
  after it (`AB1234567-001`); the newer layout and the trade confirmations do not, so the profile
  gives the number without one and a profile that names the suffix is refused. The suffix is kept
  in each row's evidence, rows are named by the number without it (so the same plan's statements
  in either layout are one plan), and statements that print two different suffixes are refused
  as two plans.
- `durableKey` is the account's lasting identity in the ledger (stored as
  `aviva_mymoney:<durableKey>`); never change it once rows are loaded.
- `institutionName` is accepted and not used; the catalogue's name is shown.
- `funds` is keyed by ISIN. Every fund a trade names needs a `name` here. `statementNames` is
  needed for a fund held through a whole year without a trade: the holdings table has no ISIN, so
  it gives how that table starts the fund's name. It is also where a name a trade's cash row
  prints goes when neither the trade table nor the fund's `name` begins it (a fund renamed between
  the two tables, say); the loader names each such row. `figi` is optional.
- `internalCash` may be present; the trade-confirmation loader reads it, and this one ignores it.

A profile describes the account holder's accounts, so keep it with the statements in the git-ignored
`exports/` directory, never in the repository.

## Running it

```bash
# Offline: the statements against themselves and each other. No database.
npx tsx scripts/import-aviva-statements.ts --profile exports/pension/profile.json \
  --file exports/pension/statement-1.pdf --file exports/pension/statement-2.pdf

# Also against a user's ledger, read-only (unlocks the vault: PORTFOLYTICS_PASSWORD or a prompt).
npx tsx scripts/import-aviva-statements.ts --profile ... --file ... --user you@example.com

# Commit.
npx tsx scripts/import-aviva-statements.ts --profile ... --file ... --user you@example.com --commit
```

Pass every statement since the plan opened, in any order. With `--commit` each statement that
has a row the ledger lacks gets one import batch, oldest first, and all the batches commit in
one transaction: the ledger check runs again inside it, and every row must still be new or an
exact duplicate of a stored row. If anything changed, nothing is written (not even the earlier
statements), the staged batches are discarded, and the script says so; run it again. Then the
ledger's units per fund and cash for the account up to the last statement's end are compared
with that statement, and the valuation is rebuilt. A statement is skipped as nothing new only
when every one of its rows is already in the ledger exactly. A re-run with the same files
imports nothing; adding next year's statement imports only its rows. A row's identity is the
plan number (without its suffix), its date, kind, fund, units, and value, and its place among
identical rows; its time is noon on its date, its kind's block of minutes, and that same place
in seconds. Neither depends on the statement's other rows or their order, with one exception:
two trades of one day, side, fund, units, and value whose printed prices differ (possible only
within the printed precision) are numbered in the order the statement lists them, so a statement
that listed them the other way round would give each the other's identity, and the commit would
refuse them as conflicts on price. Numbering them by price instead would renumber any such pair
already loaded, so the numbering is kept. Undo with `scripts/rollback-import-batch.ts`, newest
batch first. The batches a run stages belong to that run: the Imports page cannot commit one on its own (it says so), only discard it, so a run stopped between staging and commit never leaves one file committed without the others. A difference found after the commit fails the run (the script exits
non-zero; the batches stand).

## What is checked

The loader refuses to go further (and with `--commit` writes nothing) unless all of these hold:

- **Each statement adds up.** The rows as they will be written equal its summary (payments in,
  charges, interest), read to every place it prints. Each trade has its own cash row of the same
  side and amount (and units, where the cash row states them, and fund, where the cash row prints
  a name) posted between three days
  before and seven days after the day it was priced, and each cash row of a trade has its trade;
  one without the other is a problem. A cash row's printed name must begin, or be the start of, a
  name the trade table, a fund's `name`, or its `statementNames` give (the PDF cuts names short
  where it wraps them); a printed name that is none of these is a problem that asks for the name to
  be added to the fund's `statementNames`. A row that prints no name rules no fund out. Trades and cash rows are paired one to one, and a trade is
  reported unmatched only when no such pairing of them all gives it a row. In the older layout each row's running balance must follow
  from the one before it, from the balance brought forward to the balance carried forward.
  Units times price gives each trade's and holding's value within what the printed figures'
  precision explains (a unit in the last place of the units and of the price, and a penny). The
  holdings table, with its cash line, adds up to the closing value. The newer layout prints no
  cash line when the plan holds no cash; then the holdings alone must add up to the closing value,
  and the cash is taken as zero (the loader says the statement states none). Two cash lines with
  different figures are a problem. Payments out, adjustments, and trade charges are
  not handled and stop the import. A row the reader does not recognise is a problem, never
  skipped, and so is a line with figures inside a contribution or transaction table that is not
  a row it reads, a heading, or a page footer.
- **The statements chain.** The first opens at zero (the plan's opening: a statement lists no
  opening holdings, so a later start cannot be checked), each opens on the day after the last
  one closed with the value it closed at (a penny of rounding is allowed), all are of the
  profile's plan, and units and cash carried from the opening equal every statement's holdings.
- **The profile fits.** `institutionSlug` is `aviva_mymoney`, and every fund has a name.
- **The ledger's boundary rules.** ISINs have a check digit that agrees, names are security names
  (printable, at most 120 characters), figures have at most twelve decimal places and their
  thousands grouped in threes, a trade's value is pounds and pence (not fractions of a penny),
  and dates are calendar dates (`src/lib/ledger/identifiers.ts`, AGENTS.md "Important Invariants"). Nothing is
  repaired to make it importable.
- **The ledger agrees** (with `--user`). The stored account matches the profile, the account has
  no rows from another source dated up to the last statement's end (they would be counted on top
  of the statements' rows), every fund resolves to one catalogue instrument or none, and no row
  conflicts with a stored one. Every row of the plan the account holds dated within a given
  statement's period must be one this run writes: a statement is the whole record of its year, and
  a row's identity includes its date, units, and value, so a corrected statement writes its
  corrected row as a new one beside the earlier row. The run is refused and names the batch to
  roll back; roll it back, then load the corrected statement.

## What is stored

Each committed statement's extracted text is stored verbatim, sealed, as its batch's raw payload
before any of its rows is written, with the extraction tool's version and the PDF's SHA-256 in
the payload's metadata. The PDF itself is not stored: the rows are derived from the text alone,
so the text is the evidence that replays them, and the hash ties it to the file it came from.
The upload limits (`src/lib/import/limits.ts`: 16 MiB of text and 200,000 lines per file) apply
to uploads through the app; this loader applies the same two limits to each statement's text,
and a yearly statement's text is far below both.

## Keeping the plan current between statements

A yearly statement arrives once a year. In between, the trades come from Aviva's trade
confirmations ("Contract note" or "Deal confirmation notice" PDFs), loaded by a separate
importer that reads the same profile and the same `pdftotext` text
(`aviva-trade-confirmations.md`). A confirmation has no cash record, so that importer records its trades
under the rule for acquisitions without one, with ids of its own. When the next yearly statement
arrives, roll the confirmation batches for its year back with `scripts/rollback-import-batch.ts`,
then load the statement, so the year rests on the statement's complete record: this loader
refuses an account that holds rows from another source in its period.
