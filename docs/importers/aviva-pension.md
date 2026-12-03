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

Trades carry the day they were priced; Aviva posts their cash up to three days later, so the
ledger's cash can differ from Aviva's by an unsettled trade for a day or two inside a year. At
each statement's end they agree.

## `pdftotext`

A PDF is read with poppler's `pdftotext -layout` (Debian and Ubuntu: `apt install
poppler-utils`; macOS: `brew install poppler`), which keeps each table row on one line. When it
is missing the loader stops with "pdftotext is not installed; install poppler-utils to read PDF
statements". A `.txt` file is taken to be that command's output, so the text can be made on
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

- `durableKey` is the account's lasting identity in the ledger (stored as
  `aviva_mymoney:<durableKey>`); never change it once rows are loaded.
- `institutionName` is accepted and not used; the catalogue's name is shown.
- `funds` is keyed by ISIN. Every fund a trade names needs a `name` here. `statementNames` is
  needed only for a fund held through a whole year without a trade: the holdings table has no
  ISIN, so it gives how that table starts the fund's name. `figi` is optional.
- `internalCash` may be present; the trade-confirmation loader reads it, and this one ignores it.

A profile describes the owner's accounts, so keep it with the statements in the git-ignored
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
imports nothing; adding next year's statement imports only its rows. Undo with `scripts/rollback-import-batch.ts`, newest batch
first.

## What is checked

The loader refuses to go further (and with `--commit` writes nothing) unless all of these hold:

- **Each statement adds up.** Its rows equal its summary (payments in, charges, interest), the
  trades equal their cash rows, units times price gives each trade's and holding's value, and
  the holdings table adds up to the closing value. Payments out, adjustments, and trade charges
  are not handled and stop the import. A row the reader does not recognise is a problem, never
  skipped.
- **The statements chain.** The first opens at zero (the plan's opening: a statement lists no
  opening holdings, so a later start cannot be checked), each opens on the day after the last
  one closed with the value it closed at (a penny of rounding is allowed), all are of the
  profile's plan, and units and cash carried from the opening equal every statement's holdings.
- **The profile fits.** `institutionSlug` is `aviva_mymoney`, and every fund has a name.
- **The ledger's boundary rules.** ISINs have a check digit that agrees, names are security names
  (printable, at most 120 characters), figures have at most twelve decimal places, and dates are
  calendar dates (`src/lib/ledger/identifiers.ts`, AGENTS.md "Important Invariants"). Nothing is
  repaired to make it importable.
- **The ledger agrees** (with `--user`). The stored account matches the profile, the account has
  no rows from another source dated up to the last statement's end (they would be counted on top
  of the statements' rows), every fund resolves to one catalogue instrument or none, and no row
  conflicts with a stored one.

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
