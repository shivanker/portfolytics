/**
 * Which export to download from each supported broker, where to find it, and what the importer
 * does with it. Static text: it names no account and no figure.
 */
const GUIDES: Array<{ broker: string; file: string; steps: string[]; imports: string[]; holdsOut: string[]; check: string }> = [
  {
    broker: "Trading 212",
    file: "History export (CSV)",
    steps: [
      "In the app or on the web, open the menu, then History, and choose the export icon.",
      "Pick a date range (Trading 212 allows at most twelve months per file) and tick Orders, Dividends, Transactions, and Interest.",
      "Export, then download the CSV when it is ready. For a longer history, export each year and upload every file; files that overlap add only the rows not already imported."
    ],
    imports: [
      "Buys and sells, with the cash that actually left or reached the account (fees, stamp duty, and currency conversion fees are inside it)",
      "Deposits and withdrawals",
      "Dividends, as paid (after withholding tax), and interest on cash"
    ],
    holdsOut: ["Stock split rows (record the split as a correction)", "Currency conversions inside the account", "Card spending and cashback", "Any action it does not recognise"],
    check: "The export states no balances, so there is no self-check. Compare the holdings afterwards with the app."
  },
  {
    broker: "Interactive Brokers",
    file: "Activity statement (CSV)",
    steps: [
      "In Client Portal, open Performance & Reports, then Statements.",
      "Run an Activity statement for one account, with the period you need (a custom date range or a year), in CSV format.",
      "Download the file. Start with the statement that covers the account's opening, then the later ones; each statement should start the day after the last one ends, and the preview warns when one does not open where the last ended."
    ],
    imports: [
      "Trades in stocks, ETFs, and mutual funds, with the commission inside the amount (stamp tax shown as tax), in the currency of the trade",
      "Option trades, as contracts times the multiplier at the per-share price; an open option is valued at its trade price",
      "Currency conversions, as one row per currency plus the commission",
      "Deposits and withdrawals, dividends (before tax) with withholding tax as its own row, interest, fees, and sales tax",
      "Splits whose ratio the statement states, and ticker or ISIN changes (the same holding, no new row)",
      "The statement's ending positions and cash, as broker evidence for Reconciliation"
    ],
    holdsOut: [
      "Option expiry, exercise, and assignment (record them as corrections)",
      "Futures, bonds, and other asset classes",
      "Mergers, spin-offs, and other corporate actions (record them as corrections)",
      "Any section it does not recognise"
    ],
    check: "The rows must reproduce the statement's own ending cash in every currency and its open positions. The preview shows any figure that disagrees, and such a file is committed only if you confirm."
  },
  {
    broker: "Any other broker",
    file: "Transactions CSV with a header row",
    steps: [
      "Export the account's transaction history as CSV.",
      "It needs a date column (YYYY-MM-DD, optionally with a time, or DD/MM/YYYY), an action or type column, and an amount column. Symbol or ISIN, quantity, price, currency, fees, and a transaction id are used when present.",
      "Choose the account the file belongs to before previewing."
    ],
    imports: ["Buys, sells, deposits, withdrawals, dividends, interest, fees, and taxes, recognised from the words in the action column", "The amount as the net cash moved, signed by the action"],
    holdsOut: ["Transfers, vests, and splits (they need a market value or ratio the file does not give)", "Rows whose action, date, or numbers cannot be read"],
    check: "No self-check: the file states no balances."
  }
];

export function BrokerGuides() {
  return (
    <section className="rounded-lg border border-line bg-panel">
      <div className="border-b border-line px-5 py-4">
        <h2 className="text-lg font-semibold">Which file to upload</h2>
        <p className="mt-1 text-sm text-muted">Upload the broker&apos;s own export, unedited. Each upload is kept exactly as sent, encrypted with your key, so it can be checked and replayed later.</p>
      </div>
      <div className="grid gap-4 p-5 laptop:grid-cols-3">
        {GUIDES.map((guide) => (
          <details key={guide.broker} className="rounded border border-line bg-paper p-4 text-sm" open>
            <summary className="cursor-pointer font-semibold">
              {guide.broker}: {guide.file}
            </summary>
            <h3 className="mt-3 font-medium">Where to get it</h3>
            <ol className="mt-1 list-decimal space-y-1 pl-5">
              {guide.steps.map((step) => (
                <li key={step}>{step}</li>
              ))}
            </ol>
            <h3 className="mt-3 font-medium">What is imported</h3>
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {guide.imports.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
            <h3 className="mt-3 font-medium">Held out, with the reason shown</h3>
            <ul className="mt-1 list-disc space-y-1 pl-5">
              {guide.holdsOut.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
            <h3 className="mt-3 font-medium">Check</h3>
            <p className="mt-1">{guide.check}</p>
          </details>
        ))}
      </div>
    </section>
  );
}
