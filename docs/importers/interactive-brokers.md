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

The statement then checks itself: opening cash plus the rows must equal the Cash Report's ending
cash in every currency, and the opening quantities plus the trades and splits must equal Open
Positions. The preview shows every figure that disagrees, and such a file is committed only when
the user confirms. The ending positions (stocks, funds, and options) and the ending cash are
stored as broker evidence for Reconciliation.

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
- **Row identities do not move.** Every row's identity is built from the row's own text, never
  from Financial Instrument Information, so a statement imported before stocks carried their ISIN
  and imported again adds nothing.
- **Mutual funds** are identified by their ISIN (the statement's Security ID) and contract id,
  with asset type `fund`. A Security ID that is not a valid ISIN holds the fund's rows out.
- **Options** are identified by their contract id and named as the statement names them (for
  example `ABC 20JUN25 50 C`), with asset type `option` and no ticker. The statement's option
  symbol (`ABC   250620C00050000`) is not a ticker, so it never reaches the shared catalogue's
  symbol or a price provider; the description passes the same name check as every instrument.

## Options

The ledger has no option contract yet. An option trade is recorded as a purchase or sale of
contracts times the multiplier (usually 100), at the per-share price the statement quotes, so
that quantity times price is the money that moved and the cash is exact. The row's description
and its statement metadata say how many contracts of which multiplier it was. Open option
positions are compared in the same units.

The limits that follow from this:

- **Valued at the trade price.** An option has no ticker a price provider knows, so while it is
  open it is valued from its own trade prices, labelled as an estimate.
- **Short positions are not modelled.** Selling an option to open gives a negative quantity with
  no cost; returns on it are not meaningful.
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
| A row whose cells do not line up with its header, a number with more than twelve decimal places, a symbol that is not a ticker, an ISIN that fails its check digit, a name that is too long | The common rules every format follows (`AGENTS.md`, "Important Invariants") |

## Keeping an account current

Each statement must start the day after the previous one ends. A gap leaves rows out; an
overlap is harmless for dated rows (rows the account already has are duplicates), but the
period's sales tax total is held out for an overlapping period because a total cannot be split.

When a new statement's account already has a committed statement of this format that ends before
the new one starts, the preview compares them and warns:

- when there are days between the previous statement's end and the new one's start;
- when the new statement's opening cash in some currency, or an opening position, is not what the
  previous statement's evidence says the account ended with. Positions are matched by the
  instrument's contract id or ISIN, so a ticker renamed in between still matches.

The offline check compares a whole run of statements before anything is uploaded. It touches
neither the database nor the network:

```bash
npx tsx scripts/check-ibkr-statement.ts --file 2023.csv --file 2024.csv --file 2025.csv
```

It checks each statement against its own totals, then each account's statements as a chain: no
gap or overlap between periods, a statement lying inside another's period reported once, and
every statement's ending cash and positions equal to the next one's opening
(`checkIbkrStatementChain`). It exits non-zero when anything does not line up.

## Notes for maintainers

- A row's import identity is built from the statement's own text (`ibkr:<account>:<kind>:...`;
  trades by the ticker the row uses, its time, quantity, and price), so it does not depend on the
  chosen zone or on later renames. WP13 changed no existing row's identity and not the statement
  summary's shape, so neither version moved.
- A statement committed before WP13 that has Transaction Fees rows: its trades were stored with
  the whole commission in `fees`. Uploading it again now gives those trades a `taxes` part, which
  shows as a conflict on `fees` and `taxes` for review rather than a silent change.
