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
yet, and a plan that no committed yearly statement ties to the profile's account.

## Which document

A **trade confirmation**: a "Contract note" (a fund bought on an exchange; it carries a SEDOL, an
order type, and a settlement date) or a "Deal confirmation notice" (one of Aviva's own funds,
named only, often several trades in one PDF). Aviva posts one to the plan's documents in its online
account after each trade. Each trade block runs from "You have SOLD" or "You have PURCHASED" to its
consideration, and gives the fund, the plan's account number, the order reference, the execution
date, the units, the price, and the consideration. Units times price must give the consideration
within what the printed figures allow. Each printed figure stands for a range of values, δ being
one unit of its last printed place: one rounded half-up stands for [X − δ/2, X + δ/2), and one
truncated (confirmations of exchange-traded funds truncate) for [X, X + δ), so units and price
each stand for [X − δ/2, X + δ). The consideration may also be rounded up, (X − δ, X], so it
stands for (X − δ, X + δ), strictly within a penny of it. Some units and price in their ranges
must multiply to a value in the consideration's range; a bound no rounding or truncation reaches
does not count (one unit at £100.00 is under £200.02, so it never makes £200.03). Units printed
to four places so add less than a ten-thousandth of a unit at the price: one unit at £100.00
cannot cost a penny. Units are
digits (grouped by commas or not) with a fraction and no `£`; the price carries a `£`; the
consideration is pounds and pence with a `£`. An order reference is letters and digits, with `-` or
`_` allowed inside, at most 40 characters; the transcribed history and the loader read the same
grammar, so the loader recognises its own rows for any reference a confirmation can carry.

The reader reads the layout strictly. A trade's field (an order reference, an execution date,
and so on), or a "You have ..." heading it does not recognise, outside a trade block is a problem,
not something skipped. A fund name that runs onto a second line must continue directly below the
name's value, with no blank line between; any other line inside a block is an unreadable line.
The execution date and time and any settlement date must be real dates, and an ISIN printed on a
confirmation must have a valid check digit, be one of the profile's funds, and agree with the
SEDOL and the name. With no ISIN printed, a SEDOL that selects one fund is refused when the
printed name names exactly one other fund. Messages name the file and its line, and every row records the file and line
it came from.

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
  that many working days, skipping Saturdays and Sundays. A **new** trade in a fund without it is
  refused, since its date cannot be placed; a trade the ledger already has is matched within five
  days either way.
- **Bank holidays.** The importer knows the England and Wales bank holidays (computed from the
  rules, with the one-off holidays listed in `bankHolidays` in `aviva-contract-note.ts`). When one
  falls between the computed execution date and the page's date, the date is uncertain: the page
  may count it as a working day or not. A **new** trade with an uncertain date is refused rather
  than dated by a guess. Give that row its execution date in `executedOn` (`YYYY-MM-DD`, a weekday
  on or before the page's date and at most ten days earlier), read from the trade's confirmation or
  from the plan's own record; a row with `executedOn` uses it as given. A one-off holiday announced
  after the list was written is not known; add it to the list.
- `units` is a decimal with a fraction (at most twelve places), `value` pounds and pence, `order`
  an order reference in the confirmation's grammar (Aviva's are digits); `type` is `Buy` or `Sell`; dates are real `YYYY-MM-DD` days, `from` is not after `to`,
  and each row's date lies between them. An order listed twice must be listed the same way. A
  fund code must carry one name throughout, and that name must not name another of the profile's
  funds than the code's. `rowCount` (optional) is the number of rows the page said it listed; the
  file is refused when it holds a different number.
- The page gives no price, so a row's price is its value over its units, to four places.
- A history row's order number is the order number on the trade's confirmation: both are Aviva's
  order reference for the trade.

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

Here `fund` is the ISIN and `date` the execution date. With `internalCash` the profile's
`accountType` must be `PENSION`, and `chargeSalesUpTo` is required. The trades of a named switch
get no cash row: the sale's proceeds stay in the plan and pay for the purchases. Every other sale
is taken to pay a charge, so the `SELL` is followed by a `FEE` for its proceeds, not a
`WITHDRAWAL`; a sale above `chargeSalesUpTo` that is in no named switch stops the import.

A switch is never written by halves. When some of a named switch's trades are among the new trades
and others are not, each missing trade must already be in the ledger without a cash leg of its
own: a `BUY` or `SELL` in pounds of the plan's account on that day, of that fund, for that value,
with no `deposit`, `withdrawal`, or `fee` beside it (a sale whose proceeds a fee already took has
none left for a switch). Each ledger trade stands for one missing trade at most, so a profile that
names one sale twice needs two. Otherwise the run is refused: give that trade's confirmation too,
or correct the switch in the profile. This is checked within a run only. A run does not know which
ledger trades an earlier run let stand for a switch's missing trade, so a profile that names one
sale in two switches lets that sale fund both when the two switches are completed in separate runs
(each run finds it in the ledger with no cash leg of its own). Name each sale in one switch only.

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
skipped. Two files with the same name are refused. The new trades are loaded as **one** import
batch. The commit's transaction matches the trades again and loads only if it would write the same
rows, every one is new, and every matched order is answered by the same ledger row as at the
check, by its id as well as its import identity; if the ledger changed meanwhile (another run
loaded them, or the statement was rolled back and loaded again, say), nothing is written and the
script says so. A run whose every trade is already in the ledger still commits a batch with no rows
when it found a match no earlier run recorded, so the match is kept (below). When an identical run
recorded the same matches between this run's check and its commit, this run writes nothing and
reports nothing new. A re-run with the same files imports nothing and records nothing. Undo with
`scripts/rollback-import-batch.ts`, newest batch first.

## Identity and times

A trade's rows are `aviva-note:<plan>:<order>:<leg>` (from a confirmation) or
`aviva-history:<plan>:<order>:<leg>` (from a history), where the leg is `deposit`, `buy`, `sell`,
`fee`, or `withdrawal`. Each leg has a fixed time on the execution day: a deposit at noon UTC, the
trade one second after noon, and a fee or withdrawal two seconds after noon. So a trade's rows are
the same whichever other trades a run loads, in whatever order the files come, and the trade's own
row keeps its time under a changed cash rule.

Earlier versions gave a day's legs consecutive seconds from noon in the order the trades were
loaded, so a trade's time depended on the other trades of its day in the same run. The ids are
unchanged. Rows loaded by those versions on a day with more than one trade, or any sale, have
other times than this version writes, and a re-run reports them as conflicts: roll those batches
back and load again.

A re-run under a changed `internalCash` (a sale that was a withdrawal is now a fee, or a trade is
now in a switch) is refused while the earlier rows stand: the loader names each order whose rows
would differ and the batches to roll back first. So is a re-run of the same kind of evidence that
prints a loaded order differently: a confirmation's execution date and time, settlement date, order
type, or name, or a history row's page date, execution date, fund code, or name, as the stored rows
record them. An order answered by another source's row (a yearly statement's, say) is compared the
same way: the record of the match keeps what its confirmation or history row printed, and a re-run
of that kind of evidence that prints it differently is refused, naming the batch that recorded the
match to roll back first. (A match recorded before the record kept this is not compared.) The same
order from the other kind of evidence is compared on its fund, side, units, value, and a date within
five days.

## What is matched, and how

Each trade is looked for among the `BUY` and `SELL` rows the plan's account already holds, from any
source: the yearly statements, a Snowball export, and rows this loader wrote earlier from either
kind of Aviva evidence.

- **By order reference first.** A row this loader wrote, from a confirmation or a history, records
  its order in its identity. It answers only for that order, and only when it agrees exactly: the same fund, side,
  units, and value, and a date within five days. An order whose row disagrees is a problem, not a
  new trade. A trade with another order number but the economics of such a row (by the test
  below, within five days) is a problem too (a lookalike): it may be the same trade under a
  misread number.
- **Otherwise by economics.** A row with no order reference answers for a trade when it has the
  same fund (by the catalogue instrument's ISIN), the same side, the same currency (pounds), the
  same units at the coarser of the two precisions (other sources print units to three places or
  more), the same cash value, and a date within five days (other sources date a trade by its
  posting or settlement). A value the row's source stated (a yearly statement's consideration, to
  the penny) must equal the confirmed one exactly. Only a value the source reconstructed from units
  and a rounded price (a Snowball export's) may differ, by £0.01 plus what that price allows over
  its units (half a unit of its last place, four places at least).
- **Never twice, never by choice.** One ledger row answers for one trade at most, and one order is
  answered by one row, across runs as well as within one: each run that finds a match no earlier
  run recorded commits a record of which row answered for which order (with no rows of its own
  when it loads nothing), a row recorded for one order is not offered to another, and an order
  recorded against a row that no longer agrees with it is refused rather than matched to another
  row. Rolling back the batch that recorded a match releases the row. The batch the answering row
  belongs to (a yearly statement's, say) cannot be rolled back while a committed record names one
  of its rows: the rollback is refused and names the batch that recorded the match, to roll back
  first. A record naming a row this loader wrote does not hold its batch, since that row names its
  order itself. When a trade could be any of several rows that
  are not copies of one another, or a row could answer for several trades that are not copies of
  one another, the run is refused with the candidates named; the importer does not choose.
  Copies (the same fund, side, units, value, and day) are paired one for one, the closest date
  first; copies of a trade left over when the rows run out are new trades.

A trade with no row is new.

A re-run therefore finds the trades it loaded before by their order, counts them as loaded by an
earlier run, and writes nothing, after checking that their stored legs are the legs the profile
writes now (above). The same order arriving with another side, units, or value is refused, not
loaded as a second trade.

## What is checked

The loader refuses to go further (and with `--commit` writes nothing) unless all of these hold:

- **The files read.** Every trade block has its fields and nothing else, units times price gives
  the consideration within the printed precision, dates are real, figures are positive with at
  most twelve decimal places, and every trade is of the profile's plan and one of its funds. An
  order in two files must agree in every printed field.
- **The profile fits.** `institutionSlug` is `aviva_mymoney`, every fund's ISIN has a check digit
  that agrees and a name that is a security name with no surrounding spaces, and `internalCash`
  balances and is on a pension.
- **The plan's account exists** and matches the profile, and a committed yearly statement of the
  plan is in that account. A statement of the plan in another account is a problem: the profile's
  account and plan do not belong together.
- **Matching is unambiguous** (above), and no ledger row answers for two orders.
- **Switches are whole** across the files given and the ledger (above).
- **The cash rule has not changed** for an order already loaded (above).
- **A statement's period is complete.** A new trade dated on or before the end of the last
  committed yearly statement of the plan is a problem: the statement is the complete record of its
  year, so the trade should already be there.
- **History dates can be placed** for every new history trade, and are certain (bank holidays,
  above).
- **The internal cash fits**: no new sale above `chargeSalesUpTo` outside a named switch.
- **Every figure can be stored exactly**: at most twelve decimal places and fewer than twenty-five
  integer digits (`src/lib/import/storable.ts`), checked before anything is stored.
- **The ledger agrees.** Every fund resolves to one catalogue instrument or none, and every row
  this run writes is new to the ledger.

## What is stored

With `--commit`, the evidence for the new trades is stored verbatim, sealed, as the batch's raw
payload before any of its rows is written:

- from confirmations, the `pdftotext` text of every confirmation that supplies a new trade or a
  new match, each after a line `==== <file name>`, with each file's extraction tool, its version,
  and the PDF's SHA-256 in the metadata;
- from a history, the JSON file exactly as read.

The PDFs themselves are not stored: the rows are derived from the text alone, so the text is the
evidence that replays them, and the hash ties it to the file it came from. The metadata also lists
the trades found already in the ledger and the row that answered for each; later runs read that
record so a row never answers for a second order. A run that loads nothing and finds no new match
commits nothing; one that loads nothing but finds a new match commits a batch with no rows, named
`aviva-contract-notes-matches-<first day>-to-<last day>`, that holds only that record.

## When the yearly statement arrives

The statement is the complete record of its year and replaces these rows. Roll the confirmation and
history batches for its year back with `scripts/rollback-import-batch.ts`, newest first, then load
the statement: the statement loader refuses an account that holds rows from another source in its
period. Afterwards, a re-run of this loader over the same confirmations finds their trades in the
statement and loads only those after it.
