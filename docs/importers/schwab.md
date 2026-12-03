# Charles Schwab

`scripts/import-schwab.ts` loads Schwab's two transaction exports into **one** ledger account:
the brokerage account's history and the Equity Award Center's history. Share awards vest in the
award account and are usually moved (or delivered straight) to the brokerage account, so the two
exports describe one pool of shares and cash; reading them together lets each be checked against
the other. The parser is `src/lib/import/schwab.ts` (pure); what happens after parsing (ledger
check, store, stage, commit, compare) is `src/lib/import/schwab-import.ts`.

This is a script, not an upload format: it needs a profile the owner writes once, and it runs on
the host.

## The two exports

| Export | Where in Schwab | Notes |
|---|---|---|
| Brokerage history | the brokerage account's **History**, then **Export** (CSV) | Ask for the whole history the site offers. The header must be `Date, Action, Symbol, Description, Quantity, Price, Fees & Comm, Amount`. |
| Equity award history | **Equity Award Center**, then **Transaction History**, then **Export** (CSV) | Each event row is followed by detail rows (one per lot) with an empty `Date`. The header must include `VestDate` and `VestFairMarketValue`. |

The menu names are as the exports were found; Schwab may rename them. Either file may be given
alone, but only both together check journals between the accounts.

Keep the files in the git-ignored `exports/` directory. Never commit them, quote them, or
summarise their figures anywhere in the repository.

## The profile

A JSON file per account, in the format the predecessor's loader used (a profile written for it
keeps working). Everything here is synthetic:

```json
{
  "account": {
    "institutionSlug": "schwab",
    "institutionName": "Charles Schwab",
    "durableKey": "brokerage",
    "name": "Schwab",
    "accountType": "GIA",
    "currency": "USD"
  },
  "brokerageRef": "...111",
  "awardsRef": "...222",
  "instruments": {
    "ACME": { "exchange": "NASDAQ", "figi": "BBG000TST004", "isin": "US00000ABD08" },
    "WIDG": { "exchange": "NYSE", "name": "Widget Co" }
  },
  "vestFairMarketValues": { "2013-06-25": "100.00" },
  "externalJournals": { "JOURNAL TO ...999": "a gift to a family member's account" },
  "openingCash": { "date": "2012-12-31", "amount": "12.34", "evidence": "The December statement's closing cash." },
  "expected": {
    "asOf": "2013-06-30",
    "source": "the June statement",
    "cash": "1421.83",
    "positions": { "ACME": "30.5", "WIDG": "10" }
  },
  "sources": { "expected": "where the expected figures came from" }
}
```

| Field | What it is |
|---|---|
| `account` | The ledger account both exports load into. `institutionSlug` must be `schwab` (the catalogue's Charles Schwab); `institutionName` is accepted and not used. `durableKey` must stay the same on every run: it is part of every row's identity. `accountType` is one of `ISA`, `GIA`, `PENSION`, `EQUITY_COMP`, `OTHER`. |
| `brokerageRef` | How the award export names the brokerage account in a journal (`Journal To Account ...111`). |
| `awardsRef` | How the brokerage export names the award account in a journal (`JOURNAL FRM ...222`, `JOURNAL TO ...222`). |
| `instruments` | An identity for every symbol the exports trade or pay income on: `exchange` (upper-case letters and digits, parts joined by `.`, `-`, or `_`), optionally `figi` (twelve upper-case letters and digits ending in a check digit that agrees), `isin` (twelve upper-case characters ending in a check digit that agrees), and `name`. These become shared catalogue rows and market-data requests, so they must have the shapes `src/lib/ledger/identifiers.ts` requires (the offline check applies the catalogue's own rules); a symbol with no identity is a problem. Give the `isin` when the same share is held at another broker: the ISIN is what resolves this account's instrument and the other broker's to one catalogue instrument, in either order. Adding or changing it never changes a row's identity, so re-running on the same exports still adds nothing. Give it from the first run when you can. Added later to an instrument that also has a `figi`, the FIGI finds the instrument and the ISIN is attached to it; added later to one with no `figi`, nothing but the symbol names the instrument, so the ISIN would make a new one, and the run is refused instead (the rows already in the ledger then name a different instrument). When the ISIN already belongs to another catalogue instrument than the FIGI, the two name different instruments and the run is refused. |
| `vestFairMarketValues` | The fair market value per share for vest dates the award export does not list: vests delivered straight to the brokerage account. A value that disagrees with the award export is a problem. |
| `externalJournals` | Brokerage journals that left or entered the portfolio (to or from an account this ledger does not track), by their exact `Description`. Each becomes a `WITHDRAWAL` or `DEPOSIT`. Any other journal is a problem. |
| `openingCash` | Cash the account held before its export begins, and how that is known. One `DEPOSIT` (or `WITHDRAWAL`) on that date. |
| `expected` | The closing cash and positions of a statement, to check the exports and the ledger against. Positions of zero may be left out. |
| `sources` | Free notes on where each figure came from; not used. |

Amounts are plain decimals of at most twelve places, dates `YYYY-MM-DD`. A field the format
does not know refuses the profile.

## Running it

```bash
# Offline: the files against each other and the profile. No database.
npx tsx scripts/import-schwab.ts --profile exports/schwab/profile.json \
  --brokerage exports/schwab/brokerage.csv --awards exports/schwab/awards.csv

# Also against the ledger, read-only.
npx tsx scripts/import-schwab.ts ... --user you@example.com

# Import.
npx tsx scripts/import-schwab.ts ... --user you@example.com --commit
```

The ledger modes unlock the user's vault with their password (`PORTFOLYTICS_PASSWORD` or a
prompt) or `--recovery-code`.

## What is checked

The import goes no further while any of these is a problem:

- **Each export against itself.** A trade's amount must be its quantity times price with fees
  (within a cent and a rounding allowance per share; reinvested dividends are not checked
  because Schwab rounds their quantity). An award sale's lots must add up to its quantity and
  its proceeds to the lots' prices less fees. No lot may leave the award account that the export
  does not show vesting. No position may be sold below zero.
- **The two exports against each other.** Cash and shares journaled between the two accounts
  are movements inside the one ledger account and write no rows, but each side must have its
  counterpart in the other export (same amount or quantity, within three days) wherever both
  exports cover the date.
- **Against the profile.** Cash must never fall below zero except by the vest tax described
  below, and the cash and positions after the last row must equal `expected`.
- **Nothing is repaired.** A figure that is not plain dollars (`-$1,234.56`, `0.0007`) or has
  more than twelve decimal places, a row whose cells do not line up with the header, or a date
  that is not `MM/DD/YYYY` refuses the file. An action the parser has not seen is reported,
  never guessed.
- **Against the ledger** (with `--user`). The stored account must have the profile's name,
  currency, and type; each instrument must resolve to one catalogue instrument or none; and no
  row may differ from a ledger row with its identity (a `CONFLICT`).
- **After a commit.** The ledger's holdings and cash for the account are compared with
  `expected`; a difference fails the run (the batches stand; inspect, then roll back if needed).

## How rows are recorded

| Export | Action | Ledger rows |
|---|---|---|
| brokerage | `Buy`, `Sell`, `Reinvest Shares` | `BUY` or `SELL` on the trade ("as of") date; the cash moves in the account |
| brokerage | `Qualified Dividend`, `Qual Div Reinvest` | `DIVIDEND`, before tax |
| brokerage | `NRA Tax Adj`, `Foreign Tax Paid` | `TAX` on the paying instrument |
| brokerage | `Credit Interest` | `INTEREST` |
| brokerage | `MoneyLink Transfer`, `Wire Sent` | `DEPOSIT` or `WITHDRAWAL` by sign |
| brokerage | `Service Fee` | `FEE`, unless a `Misc Cash Entry` waives it the same day (then neither is a row) |
| brokerage | `Stock Plan Activity` | a vest delivered here: `DEPOSIT` + `BUY` (below) |
| brokerage | `Journaled Shares` | from the award account: no row; before the award export begins: `DEPOSIT` + `BUY` at the row's price |
| brokerage | `Journal` | to or from the award account: no row; vest tax: no row (below); named in `externalJournals`: `DEPOSIT` or `WITHDRAWAL` |
| awards | `Deposit` | a vest: `DEPOSIT` + `BUY` (below) |
| awards | `Sale` | `SELL` at the lots' average price; the proceeds stay in the account |
| awards | `Dividend`, `Tax Withholding` | `DIVIDEND` before tax, `TAX` |
| awards | `Journal` | to the brokerage account: no row |

Each row's evidence (`metadata.schwab`) names the file, line, original cells, and the rule
applied.

### Vests

Shares that vest arrive with no cash paid, so the rule in `AGENTS.md` "Acquisitions Without A
Cash Record" applies: a `DEPOSIT` of the vest's value followed by a `BUY` of the shares for the
same amount, both on the **vest date**, at the vest's fair market value. That value comes from
the award export's detail line, or for a vest delivered straight to the brokerage account (whose
row has no price) from the award export's value for that vest date or `vestFairMarketValues`. A
delivery is matched to the latest known vest date at most ten days before it was posted; with
none, the run asks for the value.

### Tax taken on a vest

Where Schwab takes tax in cash on a vest delivered to the brokerage account (a journal
`Gencash transaction for SPS RS Lapse Tax` on the day the delivery is posted), that tax was never
the account holder's money. So it comes off that vest's `DEPOSIT`, the
journal writes no row of its own, and the `BUY` stays at the vest's whole value. The ledger's cash
is therefore short by the tax from the vest date until those shares are sold: this is expected,
and the check for missing cash does not count it (the script prints the lowest ledger balance
with the tax owed).

On a day with several deliveries, each journal is paired with the delivery of its size (the
smallest journal with the smallest delivery). The tax should be one share of each vest's value;
a vest whose share differs from the median share by more than one hundredth of the median is a problem (a wrong fair
market value, vest date, or pairing). Journals that cannot be paired stop the import.

## Keeping the account current

Download both exports again (the whole history is simplest) and run the same command. Each row's
identity comes from its own facts and does not depend on the file's order or date range, so the
ledger's rows are recognised as duplicates and only the rows it lacks are added: a re-run on the
same files stores nothing and adds nothing. Update `expected` to the newer statement first, and
add `vestFairMarketValues` for any new vest delivered straight to the brokerage account.

The checks need the whole history: if Schwab stops offering the earliest rows, the offline check
can no longer reproduce `expected` from the files, and the import refuses. `openingCash` covers
cash held before the export begins; shares held before it are not handled yet.

Each commit is one import batch per file, and both commit in one transaction: the ledger check
runs again inside it and every row must still be new or an exact duplicate of a stored row, or
nothing is written and the staged batches are discarded. A file is "nothing new", and stores
nothing, only when every one of its rows is already in the ledger exactly. Undo one with
`npx tsx scripts/rollback-import-batch.ts --user <email> --batch <id> --commit`; the engine
refuses while a later batch confirms its rows as duplicates, so roll back the latest batch first.
