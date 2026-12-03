# Aviva workplace pension: trade confirmations

`scripts/import-aviva-contract-notes.ts` keeps an Aviva workplace pension (MyMoney) current
between yearly statements. It reads the trade confirmations Aviva sends after each trade, or a
transcription of the plan's online transaction history, matches each trade against the rows the
ledger already has for the plan, and loads only the ones it lacks. It is a command-line loader run
on the host; the app has no upload for these files. The reader is
`src/lib/import/aviva-contract-note.ts` (pure: no database, network, or logging), the matching and
loading is `src/lib/import/aviva-contract-note-load.ts`, and `src/lib/import/pdf-text.ts` turns a
PDF into text.

The yearly statements come first: load them with `scripts/import-aviva-statements.ts`
([aviva-pension.md](aviva-pension.md)). This loader refuses a plan whose account does not exist
yet.

## Which document

A **trade confirmation**: a "Contract note" (a fund bought on an exchange; it carries a SEDOL, an
order type, and a settlement date) or a "Deal confirmation notice" (one of Aviva's own funds,
named only, often several trades in one PDF). Aviva posts one to the plan's documents in its online
account after each trade. Each trade block runs from "You have SOLD" or "You have PURCHASED" to its
consideration, and gives the fund, the plan's account number, the order reference, the execution
date, the units, the price, and the consideration. Units times price must give the consideration
within a few pence.

A confirmation records the trade and nothing else: no contribution, no charge, no cash balance. So
the plan is, for these months, a source without a cash record, and its rows follow the rule for
acquisitions without one (AGENTS.md): a purchase is a `DEPOSIT` of its cost then the `BUY`; a sale
is the `SELL` then a `WITHDRAWAL` of its proceeds; each on the day the trade was priced, at the
confirmed price. With `internalCash` in the profile the plan pays nothing out (below).

### The transaction history, in place of confirmations

The plan's online "Transaction history" page lists the same trades (date, fund, direction, units,
order number, value) and has no download. `--history` takes a JSON transcription of it. Its shape,
with synthetic values:

```json
{
  "source": "Transaction history, all transactions, completed",
  "planNumber": "AB1234567",
  "from": "2025-01-01",
  "to": "2025-11-30",
  "readOn": "2025-12-01",
  "funds": {
    "OWN_01": { "isin": "GB00BBBBBBB2", "shownWorkingDaysAfterExecution": 1 },
    "EX01.LN": { "isin": "GB00B0AAAA10" }
  },
  "rows": [
    { "date": "2025-06-18", "name": "Av MyM Example Global Equity Tracker", "code": "OWN_01", "type": "Buy", "units": "118.3000", "order": "700000301", "value": "770.10" },
    { "date": "2025-06-09", "name": "Example Listed Idx Trst I Acc", "code": "EX01.LN", "type": "Sell", "units": "7.2000", "order": "700000303", "value": "18.36" }
  ]
}
```

- `funds` maps each fund code the page shows to the fund's ISIN (its check digit must agree).
- The page dates a trade in one of Aviva's own funds a working day after it was priced;
  `shownWorkingDaysAfterExecution` says how many, and the execution date is the page's date less
  that many working days (Saturdays and Sundays are skipped; bank holidays are not known). A **new**
  trade in a fund without it is refused, since its date cannot be placed; a trade the ledger
  already has is matched within five days either way.
- `units` is a decimal with a fraction (at most twelve places), `value` pounds and pence, `order`
  digits; `type` is `Buy` or `Sell`; each row's date lies between `from` and `to`. An order listed
  twice must be listed the same way.
- The page gives no price, so a row's price is its value over its units, to four places.

A history row's id is `aviva-history:<plan>:<order>`, a confirmation's `aviva-note:<plan>:<order>`.
Each kind matches the other's rows as trades the ledger already has, so loading both never counts a
trade twice.

## `pdftotext`

A PDF is read with poppler's `pdftotext -layout` (Debian and Ubuntu: `apt install poppler-utils`;
macOS: `brew install poppler`). A `.txt` file is taken to be that command's output, so the text can
be made on another machine and passed instead of the PDF. See
[aviva-pension.md](aviva-pension.md#pdftotext).

## The profile

The same profile file the statement loader reads ([aviva-pension.md](aviva-pension.md#the-profile)):
`institutionSlug` must be `aviva_mymoney`, `planNumber` is the plan every confirmation must be of,
and `funds` is keyed by ISIN with a full `name` for each. Two fields matter more here:

- **`statementNames`** is how a fund is recognised in a confirmation that names it without a SEDOL
  (Aviva's own funds): a fund matches when the confirmation's name, ignoring case, spaces, and
  punctuation, starts with its `name` or one of its `statementNames`. A fund with a SEDOL is
  matched by it (a UK SEDOL is characters five to eleven of the ISIN). A trade that matches no
  fund, or more than one, is a problem.
- **`internalCash`** (optional) is read only by this loader; a statement has the plan's cash rows
  itself. It is the Snowball importer's entry ([snowball.md](snowball.md#internal-cash-switches-and-charge-sales)):

```json
"internalCash": {
  "switches": [
    {
      "note": "Moved out of the old fund",
      "trades": [
        { "date": "2025-04-02", "fund": "GB00AAAAAAA6", "side": "SELL", "value": "270.00" },
        { "date": "2025-04-03", "fund": "GB00BBBBBBB2", "side": "BUY", "value": "270.00" }
      ]
    }
  ],
  "chargeSalesUpTo": "5.00"
}
```

Here `fund` is the ISIN and `date` the execution date. The trades of a named switch get no cash
row: the sale's proceeds stay in the plan and pay for the purchases. Every other sale is taken to
pay a charge, so the `SELL` is followed by a `FEE` for its proceeds, not a `WITHDRAWAL`; a sale
above `chargeSalesUpTo` that is in no named switch stops the import.

## Running it

```bash
# Offline: the files against the profile. No database.
npx tsx scripts/import-aviva-contract-notes.ts --profile exports/pension/profile.json \
  --file exports/pension/notes/note-1.pdf --file exports/pension/notes/note-2.pdf

# Or the transcribed history.
npx tsx scripts/import-aviva-contract-notes.ts --profile exports/pension/profile.json \
  --history exports/pension/history.json

# Match against a user's ledger, read-only (unlocks the vault: PORTFOLYTICS_PASSWORD or a prompt).
npx tsx scripts/import-aviva-contract-notes.ts --profile ... --file ... --user you@example.com

# Load the trades the ledger lacks, then rebuild the valuation.
npx tsx scripts/import-aviva-contract-notes.ts --profile ... --file ... --user you@example.com --commit
```

Pass every confirmation you have, in any order; the ones whose trades the ledger already has are
skipped. The new trades are loaded as **one** import batch. The commit's transaction matches the
trades again and loads only if the same trades are still missing and every row is new; if the
ledger changed meanwhile (another run loaded them, say), nothing is written and the script says
so. A re-run with the same files imports nothing. Undo with `scripts/rollback-import-batch.ts`, newest batch first.

## What is matched, and how

Each trade is looked for among the `BUY` and `SELL` rows the plan's account already holds, from any
source (the yearly statements, a Snowball export, the other kind of Aviva evidence), except rows
this loader wrote from the same kind of evidence. A ledger row answers for a trade when it has the
same fund (by the catalogue instrument's ISIN), the same direction, the same units to within
0.0006 (other sources round units to three places), and a date within five days (other sources date
a trade by its posting or settlement); the closest date wins, and each ledger row answers for one
trade at most. A trade with no such row is new.

Rows this loader wrote earlier are left out of that search on purpose: a re-run finds them by their
import identity (`aviva-note:<plan>:<order>:<leg>`) instead, counts them as loaded by an earlier
run, and writes nothing.

## What is checked

The loader refuses to go further (and with `--commit` writes nothing) unless all of these hold:

- **The files read.** Every trade block has its fields, units times price gives the consideration,
  figures are positive with at most twelve decimal places, and every trade is of the profile's plan
  and one of its funds. An order in two files must agree.
- **The profile fits.** `institutionSlug` is `aviva_mymoney`, every fund's ISIN has a check digit
  that agrees and a name that is a security name, and `internalCash` balances.
- **The plan's account exists** and matches the profile (its statements are loaded first).
- **A statement's period is complete.** A new trade dated on or before the end of the last
  committed yearly statement of the plan is a problem: the statement is the complete record of its
  year, so the trade should already be there.
- **History dates can be placed** for every new history trade.
- **The internal cash fits**: no new sale above `chargeSalesUpTo` outside a named switch.
- **The ledger agrees.** Every fund resolves to one catalogue instrument or none, and no row
  conflicts with a stored one.

## What is stored

With `--commit`, the evidence for the new trades is stored verbatim, sealed, as the batch's raw
payload before any of its rows is written:

- from confirmations, the `pdftotext` text of every confirmation that supplies a new trade, each
  after a line `==== <file name>`, with each file's extraction tool, its version, and the PDF's
  SHA-256 in the metadata;
- from a history, the JSON file exactly as read.

The PDFs themselves are not stored: the rows are derived from the text alone, so the text is the
evidence that replays them, and the hash ties it to the file it came from. The metadata also lists
the trades found already in the ledger and the row that answered for each.

## When the yearly statement arrives

The statement is the complete record of its year and replaces these rows. Roll the confirmation and
history batches for its year back with `scripts/rollback-import-batch.ts`, newest first, then load
the statement: the statement loader refuses an account that holds rows from another source in its
period. Afterwards, a re-run of this loader over the same confirmations finds their trades in the
statement and loads only those after it.
