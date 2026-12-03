# Interactive Brokers activity statements

The importer reads Interactive Brokers' own activity statement in CSV form and checks the rows it
makes against the totals the statement states. The parser is `src/lib/import/ibkr-statement.ts`;
`src/lib/import/formats/ibkr-activity.ts` gives it the statement-format registry's shape.

## Which statement to download

1. In Client Portal, open **Performance & Reports**, then **Statements**.
2. Run the **Activity** statement (the default template) for **one account**, in **CSV** format.
   A statement that covers several accounts is refused: download one per account.
3. Choose the period: a calendar year, or a custom date range. Start with the statement that
   covers the account's opening, then the later ones in order.

The default Activity template has every section the importer needs. If you build a custom
template, keep these sections:

| Section | Why it is needed |
|---|---|
| Account Information, Statement | The account number, base currency, and period |
| Cash Report | Opening and ending cash per currency (the self-check), and the period's sales tax |
| Mark-to-Market Performance Summary | The quantities the statement opens with |
| Open Positions | The quantities and values it ends with (the self-check, and broker evidence) |
| Trades | Stocks, ETFs, mutual funds, options, and currency conversions |
| Transaction Fees | Stamp tax and similar, split out of a trade's commission |
| Corporate Actions | Splits and identifier changes |
| Deposits & Withdrawals, Dividends, Withholding Tax, Interest, Fees | The other cash movements |
| Financial Instrument Information | Every instrument's contract id, ISIN, name, and contract size |

Sections that only restate others (Net Asset Value, Change in NAV, the performance summaries,
Forex Balances, accruals, Codes, notes, Collateral for Customer Borrowing) are recognised and
not imported. Any other section's rows are held out with a reason, so nothing is skipped
silently.

## What is read

Every cash-moving row becomes one ledger row in the currency Interactive Brokers moved it in.

| Statement rows | Ledger rows |
|---|---|
| Trades in Stocks (including ETFs) and Mutual Funds | `BUY` or `SELL`; the commission is inside the amount. A fund order, which has a trade date and no time, is dated at midnight in the statement's zone. |
| Trades in Equity and Index Options | `BUY` or `SELL` of contracts times the multiplier at the per-share price (see "Options") |
| Trades in Forex | One `FX` row per currency, and a `FEE` for the commission |
| Transaction Fees | No row of its own: the fee is already inside its trade's commission. A tax (stamp tax, a financial transaction tax) is moved from the trade's `fees` to its `taxes`; the amount does not change. |
| Corporate Actions: a split | `SPLIT` with the shares added (or removed), when the statement states the ratio and its quantity is exactly what that ratio does to the holding just before it |
| Corporate Actions: a CUSIP/ISIN change | No row: the same holding under a new identifier (see "Instruments") |
| Deposits & Withdrawals | `DEPOSIT` or `WITHDRAWAL` |
| Dividends | `DIVIDEND`, gross, attached to the instrument that paid it |
| Withholding Tax | `TAX`, attached to the instrument |
| Interest | `INTEREST` |
| Fees | `FEE` |
| Cash Report "Sales Tax" | One `TAX` for the period, dated on its last day (the statement gives a total only) |

A trade is read only when its figures agree with each other: the quantity, price, proceeds, and
commission must all be stated (an empty cell or `--` is never read as zero), a purchase must pay
and a sale receive, the proceeds must be the quantity (in the ledger's units) times the price to
within half a unit of the price's last printed place per unit plus a cent, and a commission must
not pay the account. A currency conversion is checked the same way on its two currencies,
except the broker's rounding residue: a conversion of no quantity whose proceeds are under a
cent is imported as written. A conversion's commission must be stated in one "Comm in" column
that names its currency (`Comm in GBP`); a conversion under a header without one, or with only a
`Comm/Fee` column, which names no currency, is held out rather than read as free.

The statement then checks itself: opening cash plus the rows must equal the Cash Report's ending
cash in every currency, and the opening quantities plus the trades and splits must equal Open
Positions. The preview shows every figure that disagrees, and such a file is committed only when
the user confirms. A statement that states no cash balance and no position has nothing to check
its rows against: the self-check reports that it could not be made, which needs the same
confirmation as a failure, never a pass. The ending positions (stocks, funds, and options) and the ending cash are
stored as broker evidence for Reconciliation.

Nothing the statement does not state is read as zero:

- A currency whose Cash Report block has no `Starting Cash` or no `Ending Cash` line fails the
  self-check ("does not state its Ending Cash"), and so does a Cash Report, Mark-to-Market, or
  Open Positions row that could not be read. A Cash Report row whose currency is neither a
  currency code nor the `Base Currency Summary` (which restates the blocks) is such a row, and so
  is an Open Positions row of a kind other than `Summary` or `Lot` (a `Lot` row is detail of its
  summary and is noted).
- The ending positions are stored as complete evidence only when the statement has an Open
  Positions section and every row of it was read (a position in an asset category the importer
  does not read also makes the list incomplete), and every `Lot` row's instrument (asset category
  and symbol) has a `Summary` row that was read; lots with no summary are a position the list
  would leave out. The ending cash is stored only when every
  currency's `Ending Cash` was read.
- The opening the consecutive-statement warning compares is complete only when the
  Mark-to-Market section is there, every row of it was read, and it opens with no holding of a
  kind the importer does not read; its cash only when every currency states `Starting Cash`.

Trade times are wall-clock times in a zone the statement does not name: US Eastern unless the
user chooses another on the upload form.

## Instruments

- **Contract id.** Every instrument is known by Interactive Brokers' contract id ("conid"),
  attached as the broker's own alias (`ibkr`, `conid`). Interactive Brokers renames tickers but
  keeps the contract id: Financial Instrument Information then lists both tickers in one cell
  ("OLD, NEW"), rows name the instrument by whichever ticker it had at the time, and every such
  row resolves to one instrument under its current ticker. A later statement that knows only the
  new ticker resolves to the same catalogue instrument through the contract id.
- **Identifier changes.** A "CUSIP/ISIN Change" corporate action takes the holding off one
  contract and puts it on another: two rows, one removing and one adding the same quantity. The
  two contracts are one instrument to the ledger (both contract ids become its aliases), so no
  row is written, and positions are compared on the newest contract. A change with one side
  missing, or with different quantities on the two sides, is held out.
- **Shapes.** The contract id, ticker, exchange, ISIN, and name reach the shared, plaintext
  instrument catalogue, so the importer accepts each only in its shape: a contract id of decimal
  digits (at most twelve), a listing exchange of capital letters and digits in parts joined by
  `.` or `-` (`NASDAQ`, `LSEETF`, `BVME.ETF`; at most sixteen characters). An instrument that
  fails holds out every row naming it, and the reason never quotes the rejected text.
- **No contract id, no rows.** A row's identity names its instrument by contract id, so a stock
  or fund whose Financial Instrument Information row leaves the contract id blank, or that the
  section does not describe at all, has every row held out (trades, dividends, withholding tax,
  splits, and its open position, which then makes the position list incomplete). Without this,
  the same trade would take a second identity in a later statement that states the id. The
  instrument missing from the section is also reported as a problem of the self-check.
- **Stocks and ETFs** are identified by ticker, listing exchange, and contract id, and by their
  ISIN when the statement's Security ID is one whose check digit agrees (read upper-cased). The
  ISIN is what lets the same share from another broker (a Trading 212 export, a Schwab profile
  that gives it) resolve to the same catalogue instrument, in either order. A Security ID that is
  a CUSIP, is empty, or fails the check leaves the instrument known by its contract id as before;
  it holds nothing out. After an identifier change the instrument carries the newest contract's
  ISIN and every contract id it has had.
- **The contract id decides within Interactive Brokers.** An instrument a statement created
  before statements gave stocks their ISIN is found by its contract id and gains the ISIN. When
  the instrument already holds a different ISIN (an identifier change, and every later statement
  that knows only the new contract), the contract id still finds it and the catalogue keeps the
  first ISIN. When the ISIN names one catalogue instrument and the contract id another (the share
  was catalogued twice before this rule), the commit is refused; an import cannot merge the two.
  A ticker that another stock used earlier, with a different contract id and no ISIN, is a new
  instrument. `docs/ARCHITECTURE.md` "Identity" has the rules.
- **Row identities do not depend on the ISIN.** A row's identity names its instrument by the
  contract id it had at the time, never by its ISIN or ticker, so a statement imported before
  stocks carried their ISIN and imported again adds nothing.
- **Mutual funds** are identified by their ISIN (the statement's Security ID) and contract id,
  with asset type `fund`. A Security ID that is not a valid ISIN holds the fund's rows out.
- **Options** are identified by their contract id, with asset type `option` and no ticker, and
  named from the parts Financial Instrument Information states: underlying ticker, expiry,
  strike, and right (for example `ABC 20JUN25 50 C`). The statement's Description column is used
  only to match the trade rows that name an option by it; it never reaches the catalogue. The
  option symbol (`ABC   250620C00050000`) is not a ticker, so it never reaches the catalogue's
  symbol or a price provider. An option without a contract id, or whose parts cannot be read, is
  held out: nothing durable would identify it to the next statement.

## Options

The ledger has no option contract yet. An option trade is recorded as a purchase or sale of
contracts times the multiplier (usually 100), at the per-share price the statement quotes, so
that quantity times price is the money that moved and the cash is exact. The row's description
and its statement metadata say how many contracts of which multiplier it was. Open option
positions are compared in the same units.

The limits that follow from this:

- **Valued at the trade price.** An option has no ticker a price provider knows, so while it is
  open it is valued from its own trade prices, labelled as an estimate.
- **Short positions carry no cost.** Selling an option to open gives a negative quantity with
  no cost, and the sale's proceeds are a realised result at once. Buying it back closes the
  short: that part of the purchase is a realised result too, not cost, so no cost carries into a
  later long position (`LedgerStepper`; a purchase that covers a short and opens a long takes
  cost only for the long part). Returns while the position is short are not meaningful.
- **Expiry, exercise, and assignment are held out.** Trades with the code `Ep` (expired), `Ex`
  (exercised), or `A` (assigned), including the stock trade an exercise or assignment produces,
  are held out with a reason and never loaded. Record the outcome as a correction batch; the
  self-check shows its effect on positions and cash until then.

## What is held out, and why

| Rows | Why |
|---|---|
| Trades and positions in other asset categories (futures, bonds, warrants, CFDs, and so on) | The ledger does not model them yet |
| An option's expiry, exercise, or assignment | See "Options" |
| An option Financial Instrument Information does not describe, or describes without a multiplier | Its contract size would have to be guessed |
| Mergers, spin-offs, stock dividends, and every other corporate action | They move cash or create instruments at a value the statement does not state as a market price; record them as corrections |
| A split whose quantity is not exactly what its ratio does to the holding | For example a fractional share paid out as cash; the quantity is never adjusted |
| A transaction fee with no trade of the same symbol and time, in another currency, larger than the commission, or shared by two orders at the same time | Whether its cash is already counted cannot be told; the trade's commission is then imported whole |
| A row whose name two instruments share | Which instrument it means cannot be told |
| A trade with an empty quantity, price, proceeds, or commission; a zero quantity or price; proceeds of the wrong sign for a purchase or sale, or not the quantity times the price; a commission that pays the account | Its cash or quantity would be a guess (see "What is read"). This includes a currency conversion whose quantity is printed as zero |
| A transaction fee with a refund among a trade's fees | The tax split out of the commission could exceed the fee it sits in |
| Every row of an instrument whose contract id or exchange is not of its shape, or of an option without a contract id or whose underlying, expiry, strike, or right cannot be read | That text would reach the shared catalogue (see "Instruments") |
| Every row of a stock or fund with no contract id, or that Financial Instrument Information does not describe | Its rows would take another identity once a statement states the contract id, and be added twice (see "Instruments") |
| A dividend or withholding-tax row whose description does not name its payer by ticker and ISIN, or whose payer Financial Instrument Information does not describe (by the ISIN, in any letter case, or by the ticker for a stock described with a CUSIP or no Security ID when no other instrument carries that ticker), or lists twice with neither ticker matching | Income from no instrument would not belong to any holding; the cash check then shows the difference |
| A currency conversion whose commission is not in one "Comm in" column naming its currency | The commission's currency cannot be told, and it is never read as zero |
| A Cash Report row whose currency cannot be read, and an Open Positions row of a kind not known | They could carry cash or a position, so the cash or the position list is not stored as complete evidence |
| A number whose thousands separators are not between groups of three digits (`1,2`), a date the calendar does not have (`2024-02-30`), a time the clock does not show, or a wall-clock time the statement's zone skipped or showed twice at a daylight-saving change | The value cannot be read as written |
| A row whose cells do not line up with its header, a number with more than twelve decimal places, a symbol that is not a ticker, an ISIN that fails its check digit, a name that is too long | The common rules every format follows (`AGENTS.md`, "Important Invariants") |

## Keeping an account current

Each statement must start the day after the previous one ends. A gap leaves rows out; an
overlap is harmless for dated rows (rows the account already has are duplicates), but the
period's sales tax total is held out for an overlapping period because a total cannot be split.

The preview decides that against the statements already committed, so the commit decides it
again: when a statement for an overlapping period was committed after the preview (two previews
staged before either commits), or the statement that overlapped was rolled back, the commit is
refused and writes nothing. Discard the preview and upload the file again. The same holds for
the identity rules: a preview staged before the importer changed how it identifies rows is
refused at commit, and so is a preview whose account has since gained an import staged under
the earlier rules.

When a new statement's account already has a committed statement of this format that ends before
the new one starts, the preview compares them and warns:

- when there are days between the previous statement's end and the new one's start;
- when the new statement's opening cash in some currency, or an opening position, is not what the
  previous statement's evidence says the account ended with. Positions are matched by the
  instrument's contract id or ISIN, so a ticker renamed in between still matches.

Only evidence the ledger accepted is compared: of the committed statements ending on the latest
day, the one whose evidence was stored or matched a stored set; evidence that conflicted with a
stored set was never stored and is ignored. Cash is compared only when the new statement states
every opening balance, and positions only when both lists are complete (see "What is read").

From the command line, `scripts/import-statement.ts` runs files through the same preview,
self-check, and commit as the Imports page. With `--commit` each file is committed on its own,
in the order given: it is not all or nothing. A file that stops the run (rows that conflict, a
failed self-check, a stale preview) leaves the files before it committed, and the output names
their batches; the files after it are not read. Without `--show-figures` it prints no figure
from the statements: held-out reasons and self-check problems have their figures masked, and
warnings are printed by kind.

The offline check compares a whole run of statements before anything is uploaded. It touches
neither the database nor the network:

```bash
npx tsx scripts/check-ibkr-statement.ts --file 2023.csv --file 2024.csv --file 2025.csv
```

It checks each statement against its own totals, then each account's statements as a chain: no
gap or overlap between periods, a statement lying inside another's period reported once, and
every statement's ending cash and positions equal to the next one's opening
(`checkIbkrStatementChain`). A figure a statement does not state is reported as one that cannot
be compared, never compared as zero. It exits non-zero when anything does not line up or a row
is held out.

## Known limits

- **An import keyed by ticker before contract ids were required is not recognised later.** An
  earlier build imported the trades of an instrument whose contract id was blank under an identity
  that named its ticker. A later statement that states the contract id gives those trades their
  contract-id identity, which does not match the stored rows, and nothing detects that the two
  are the same trades. Roll such an import back before loading the later statement.
- **Holding out an unreadable conversion commission can renumber an identical conversion.** A
  currency conversion whose header has no single `Comm in XXX` column is held out. In a statement
  that repeats the Trades header, an identical conversion under another header is then numbered
  among fewer rows, so its `#2` can become its first. Roll back such a statement loaded by an
  earlier build and load it again.

## Notes for maintainers

- A row's import identity is `ibkr:<account>:<kind>:...`. A trade's is
  `trade:<contract id>:<date>T<time>:<quantity>:<price>`: the contract id the instrument had at
  the trade's time (so a statement that also covers a later identifier change gives the same
  id), the wall-clock time as written (a date-only fund order at `T00:00:00`), and the quantity
  and price as exact decimals (`1,000` and `1000.0` are both `1000`). Executions alike in all of
  those are numbered `#2`, `#3` in the order of their proceeds and commission, never of the
  file. A currency conversion's legs are `fx:<pair>:<date>T<time>:<quantity>:<price>:<leg>` and a
  split's `split:<contract id>:<date>T<time>:<quantity>`, numbered the same way
  (`numberRepeated`, linear in the number of rows before each group's sort). The identity
  never depends on the printed ticker or the chosen zone, and a corrected commission or proceeds
  keeps it, so the difference shows as a conflict rather than a second row. Statement summary
  version 3 dates from this rule (version 2 identified trades by the ticker the row printed, its
  time as written, quantity, and price, numbered in file order); an account holding an import
  staged under an earlier version is refused until that import is rolled back.
- A statement committed before WP13 that has Transaction Fees rows: its trades were stored with
  the whole commission in `fees`. Uploading it again now gives those trades a `taxes` part, which
  shows as a conflict on `fees` and `taxes` for review rather than a silent change.
