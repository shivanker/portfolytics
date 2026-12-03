import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TransactionSource, TransactionType } from "@prisma/client";
import { Decimal } from "@/lib/decimal";
import { detectFormats, getFormat, StatementFormatError } from "@/lib/import/formats";
import { computeDedupKey } from "@/lib/ledger/dedup";
import type { CanonicalAccount, CanonicalTransaction } from "@/lib/ledger/types";

/** Synthetic statements (invented accounts, instruments, and amounts). */
const fixture = (name: string) => fs.readFileSync(path.join(process.cwd(), "tests/fixtures/statements", name), "utf8");
const IBKR_Q1 = fixture("ibkr-2025-q1.csv");
const IBKR_FEB_JUN = fixture("ibkr-2025-feb-jun.csv");
const T212 = fixture("trading212-2025.csv");

const t212Account: CanonicalAccount = { institutionSlug: "trading212", durableKey: "upload:test", name: "T212 test", currency: "GBP" };
const genericAccount: CanonicalAccount = { institutionSlug: "manual", durableKey: "num:G-1", name: "Generic test", currency: "GBP" };

const row = (tx: CanonicalTransaction) => [tx.tradeDate.toISOString(), tx.type, tx.amount, tx.currency, tx.quantity ?? null, tx.price ?? null, tx.fees, tx.taxes];

describe("the format registry", () => {
  it("detects each format by its own signature, a broker's format before the generic CSV", () => {
    expect(detectFormats(IBKR_Q1, "a.csv").map((d) => [d.format.id, d.detection.confidence])).toEqual([["ibkr-activity-statement", "certain"]]);
    expect(detectFormats(T212, "a.csv").map((d) => [d.format.id, d.detection.confidence])).toEqual([
      ["trading212-csv", "certain"],
      ["generic-csv", "possible"]
    ]);
    expect(detectFormats("Date,Action,Amount\n2025-01-01,Deposit,10\n", "a.csv").map((d) => d.format.id)).toEqual(["generic-csv"]);
    expect(detectFormats("hello world\nnot a statement", "a.txt")).toEqual([]);
    expect(detectFormats("Event,Date,Symbol\nBUY,2024-01-01,ABC\n", "a.csv")).toEqual([]);
  });

  it("detects a statement whose first line carries a byte-order mark", () => {
    expect(detectFormats(`﻿${IBKR_Q1}`, "a.csv")[0].format.id).toBe("ibkr-activity-statement");
  });

  it("knows each format by id", () => {
    expect(getFormat("trading212-csv")?.identifiesAccount).toBe(false);
    expect(getFormat("ibkr-activity-statement")?.identifiesAccount).toBe(true);
    expect(getFormat("generic-csv")?.institutionSlug).toBeNull();
    expect(getFormat("nope")).toBeNull();
  });
});

describe("Trading 212 history exports", () => {
  const parse = (content = T212, account = t212Account) => getFormat("trading212-csv")!.parse(content, { account });

  it("maps every supported action to a net amount in the account currency", () => {
    const parsed = parse();
    expect(parsed.transactions.map(row)).toEqual([
      ["2025-01-02T09:00:00.000Z", TransactionType.DEPOSIT, "2000", "GBP", null, null, "0", "0"],
      // A US share: the price is quoted in USD, not the cash currency, so it is kept with its own
      // currency (priceCurrency, below) for the price anchors and cross-check only.
      ["2025-01-03T14:31:05.120Z", TransactionType.BUY, "-720.45", "GBP", "4.5", "200", "0.45", "0"],
      // A London share priced in pence: 2500 GBX is 25 GBP; stamp duty is the tax breakdown.
      ["2025-01-06T08:15:00.000Z", TransactionType.BUY, "-2505", "GBP", "100", "25", "0", "5"],
      // The dividend as paid; its withholding tax is in USD, so it is kept in metadata only.
      ["2025-02-14T12:00:00.000Z", TransactionType.DIVIDEND, "1.53", "GBP", null, null, "0", "0"],
      ["2025-03-01T00:05:00.000Z", TransactionType.INTEREST, "1.11", "GBP", null, null, "0", "0"],
      ["2025-03-10T15:00:00.000Z", TransactionType.SELL, "261.75", "GBP", "-1.5", "220", "0.15", "0"],
      ["2025-03-20T10:00:00.000Z", TransactionType.WITHDRAWAL, "-100", "GBP", null, null, "0", "0"]
    ]);
    expect(parsed.transactions.map((tx) => tx.priceCurrency ?? null)).toEqual([null, "USD", null, null, null, "USD", null]);
    expect(parsed.transactions.every((tx) => tx.source === TransactionSource.CSV && tx.account === t212Account)).toBe(true);
    expect(parsed.check).toBeNull();
    expect(parsed.evidence).toEqual([]);
  });

  it("keeps what it does not record as a field in the row's metadata", () => {
    const [, buy, , dividend] = parse().transactions;
    expect(buy.metadata).toEqual({ trading212: { line: 3, action: "Market buy", quotedPrice: "200 USD", exchangeRate: "1.25000000" } });
    expect(dividend.metadata).toEqual({ trading212: { line: 5, action: "Dividend (Dividend)", "Withholding tax": "0.34 USD", quotedPrice: "0.425 USD" } });
    expect(buy.instrument).toEqual({ isin: "US99999XMP17", symbol: "XMPL", name: "Example Corp", currency: "USD", aliases: [{ source: "trading212", aliasType: "symbol", aliasValue: "XMPL" }] });
  });

  it("holds out stock split rows with the reason, and counts nothing silently", () => {
    const parsed = parse();
    expect(parsed.heldOut.map((r) => [r.location, r.reason])).toEqual([
      ["line 8", "Trading 212 records a stock split as a closing and an opening row. Splits are not imported from this file yet; record the split as a correction."],
      ["line 9", "Trading 212 records a stock split as a closing and an opening row. Splits are not imported from this file yet; record the split as a correction."]
    ]);
    const dataLines = T212.trim().split("\n").length - 1;
    expect(parsed.transactions.length + parsed.heldOut.length).toBe(dataLines);
  });

  it("holds out unsupported actions and unreadable cells instead of failing the file", () => {
    const header = T212.split("\n")[0];
    const content = [
      header,
      "Currency conversion,2025-04-01 10:00:00,,,,,FX-1,,,,,,,10.00,GBP,,,,,,",
      "Card debit,2025-04-02 10:00:00,,,,,CARD-1,,,,,,,-5.00,GBP,,,,,,",
      "Dividend (Return of capital),2025-04-03 10:00:00,US99999XMP17,XMPL,Example Corp,,,1,1,USD,,,,0.80,GBP,,,,,,",
      "Mystery action,2025-04-04 10:00:00,,,,,M-1,,,,,,,1.00,GBP,,,,,,",
      "Deposit,04/05/2025,,,,,DEP-9,,,,,,,1.00,GBP,,,,,,",
      "Deposit,2025-04-06 10:00:00,,,,,DEP-10,,,,,,,1.0.0,GBP,,,,,,",
      "Market buy,2025-04-07 10:00:00,US99999XMP17,XMPL,Example Corp,,ORD-9,,200,USD,1.25,,,10.00,GBP,,,,,,"
    ].join("\n");
    const parsed = parse(content);
    expect(parsed.transactions).toEqual([]);
    expect(parsed.heldOut.map((r) => r.reason)).toEqual([
      "Currency conversions inside the account are not imported yet.",
      "Card spending and cashback are not imported. Add the cash movement as a correction if the account's cash must include it.",
      '"Dividend (Return of capital)" rows are not imported yet: the dividend income is imported from the dividend row itself.',
      'The action "Mystery action" is not supported by this importer.',
      'Time "04/05/2025" is not a date and time this importer reads (YYYY-MM-DD HH:MM:SS); the row is not imported.',
      'Total "1.0.0" is not a number; the row is not imported.',
      "No. of shares must be a positive number on a trade; the row is not imported."
    ]);
  });

  it("numbers a repeated id, and keys a row without an id by its facts so an overlapping export adds nothing new", () => {
    const header = T212.split("\n")[0];
    const lines = T212.trim().split("\n").slice(1);
    const dividend = lines.find((line) => line.startsWith("Dividend"))!;
    // The same rows in a different order, with the dividend's identical twin.
    const later = parse([header, dividend, ...lines.slice().reverse(), dividend].join("\n"));
    const first = parse();
    const keys = (txs: CanonicalTransaction[]) => new Set(txs.map(computeDedupKey));
    for (const key of keys(first.transactions)) expect(keys(later.transactions).has(key)).toBe(true);
    const dividends = later.transactions.filter((tx) => tx.type === TransactionType.DIVIDEND);
    expect(dividends.map((tx) => tx.stableRowKey).sort()).toEqual(["1", "2", "3"]);

    const repeated = parse([header, lines[0], lines[0].replace("2000.00", "2500.00")].join("\n"));
    expect(repeated.transactions.map((tx) => tx.externalId)).toEqual(["DEP-0001", "DEP-0001#2"]);
  });

  it("numbers rows without an id among rows with the same day, not the same instant, so equal movements on one day are both kept", () => {
    // Review 2, finding 4: two equal dividends on one day at different times had one identity.
    const header = T212.split("\n")[0];
    const dividend = T212.split("\n").find((line) => line.startsWith("Dividend"))!;
    const later = dividend.replace("2025-02-14 12:00:00", "2025-02-14 16:45:00");
    const parsed = parse([header, dividend, later].join("\n"));
    expect(parsed.transactions).toHaveLength(2);
    expect(parsed.transactions.map((tx) => tx.stableRowKey)).toEqual(["1", "2"]);
    expect(new Set(parsed.transactions.map(computeDedupKey)).size).toBe(2);
  });

  it("holds out a row whose Total's sign contradicts its action, and never flips it (review 2, finding 5)", () => {
    const header = T212.split("\n")[0];
    const content = [
      header,
      "Deposit,2025-04-01 10:00:00,,,,,DEP-N,,,,,,,-50.00,GBP,,,,,,",
      "Limit sell,2025-04-02 10:00:00,US99999XMP17,XMPL,Example Corp,,ORD-N,1,200.00,USD,1.25,,,-160.00,GBP,,,,,,",
      "Market buy,2025-04-03 10:00:00,US99999XMP17,XMPL,Example Corp,,ORD-M,1,200.00,USD,1.25,,,-160.00,GBP,,,,,,",
      "Withdrawal,2025-04-04 10:00:00,,,,,WD-N,,,,,,,-20.00,GBP,,,,,,",
      "Withdrawal,2025-04-05 10:00:00,,,,,WD-P,,,,,,,20.00,GBP,,,,,,",
      "Interest on cash,2025-04-06 10:00:00,,,,,INT-N,,,,,,,-0.10,GBP,,,,,,"
    ].join("\n");
    const parsed = parse(content);
    expect(parsed.heldOut.map((r) => [r.location, r.reason])).toEqual([
      ["line 2", 'Total "-50.00" is negative, but a deposit brings cash in. The importer never changes a sign: if the row reverses a deposit, record it as a correction.'],
      ["line 3", 'Total "-160.00" is negative, but a sale brings cash in. The importer never changes a sign: if the row reverses a sale, record it as a correction.'],
      ["line 4", 'Total "-160.00" is negative, but Trading 212 writes a purchase\'s Total as the positive amount paid. The importer never changes a sign: if the row reverses a purchase, record it as a correction.'],
      ["line 6", 'Total "20.00" is positive, but a withdrawal takes cash out and this file writes withdrawals as negative amounts. The importer never changes a sign: if the row returns a withdrawal, record it as a correction.']
    ]);
    expect(parsed.transactions.map((tx) => [tx.type, tx.amount])).toEqual([
      [TransactionType.WITHDRAWAL, "-20"],
      [TransactionType.INTEREST, "-0.1"]
    ]);
  });

  it("reads old exports whose headings carry the currency, and Time (UTC)", () => {
    const content = ["Action,Time (UTC),ISIN,Ticker,Name,No. of shares,Price / share,Currency (Price / share),Exchange rate,Total (GBP),Stamp duty (GBP),ID", "Market buy,2021-06-01 10:00:00,GB00SAMPLE09,SMPL,Sample,10,2500,GBX,1,251.25,1.25,OLD-1"].join("\n");
    const [buy] = parse(content).transactions;
    expect(row(buy)).toEqual(["2021-06-01T10:00:00.000Z", TransactionType.BUY, "-251.25", "GBP", "10", "25", "0", "1.25"]);
  });

  it("reports columns it does not read and a currency that differs from the account's", () => {
    const content = T212.replace("Action,Time,", "Action,Time,Mystery column,").replace(/\n([^,\n]*),([^,\n]*),/g, "\n$1,$2,x,");
    expect(parse(content, { ...t212Account, currency: "EUR" }).notes).toEqual([
      "Column not read: Mystery column.",
      "The file's totals are in GBP, but the account's currency is EUR. Amounts are recorded in the currency the file gives."
    ]);
  });

  it("refuses an account at another broker, and a missing account", () => {
    expect(() => parse(T212, genericAccount)).toThrow(StatementFormatError);
    expect(() => getFormat("trading212-csv")!.parse(T212, {})).toThrow("Choose the Trading 212 account this file belongs to.");
  });
});

describe("generic transactions CSV", () => {
  const parse = (content: string) => getFormat("generic-csv")!.parse(content, { account: genericAccount });

  it("maps recognised actions to net signed amounts, with exact decimals", () => {
    const parsed = parse(
      [
        "Date,Type,Symbol,ISIN,Quantity,Price,Amount,Currency,Commission,Reference",
        "2025-01-02,Deposit,,,,,1000.10,GBP,,R-1",
        "02/01/2025,Buy,ABC,XS0000000AB5,3,100.123456789,300.37,GBP,0.0,R-2",
        "2025-01-05T10:00:00Z,Sell,ABC,XS0000000AB5,1,110,109.5,GBP,0.5,R-3",
        "2025-01-06,Dividend,ABC,XS0000000AB5,,,1.2,GBP,,R-4",
        "2025-01-07,Account fee,,,,,2,GBP,,R-5",
        "2025-01-08,Withdrawal,,,,,50,GBP,,R-6"
      ].join("\n")
    );
    expect(parsed.transactions.map(row)).toEqual([
      ["2025-01-02T00:00:00.000Z", TransactionType.DEPOSIT, "1000.1", "GBP", null, null, "0", "0"],
      ["2025-01-02T00:00:00.000Z", TransactionType.BUY, "-300.37", "GBP", "3", "100.123456789", "0", "0"],
      ["2025-01-05T10:00:00.000Z", TransactionType.SELL, "109.5", "GBP", "-1", "110", "0.5", "0"],
      ["2025-01-06T00:00:00.000Z", TransactionType.DIVIDEND, "1.2", "GBP", null, null, "0", "0"],
      ["2025-01-07T00:00:00.000Z", TransactionType.FEE, "-2", "GBP", null, null, "0", "0"],
      ["2025-01-08T00:00:00.000Z", TransactionType.WITHDRAWAL, "-50", "GBP", null, null, "0", "0"]
    ]);
    expect(parsed.transactions[1].externalId).toBe("R-2");
    expect(parsed.heldOut).toEqual([]);
  });

  it("holds out what it cannot support, each with its line and reason", () => {
    const parsed = parse(
      [
        "Date,Action,Symbol,Quantity,Amount,Currency",
        "2025-01-02,Transfer in,ABC,5,0,GBP",
        "2025-01-03,Stock vest,ABC,5,0,GBP",
        "2025-01-04,Reorganisation,ABC,5,0,GBP",
        "2025-13-01,Deposit,,,10,GBP",
        "2025-01-05,Buy,,1,10,GBP",
        "2025-01-06,Deposit,,,ten,GBP",
        "2025-01-07,Deposit,,,10,pounds"
      ].join("\n")
    );
    expect(parsed.transactions).toEqual([]);
    expect(parsed.heldOut.map((r) => [r.location, r.reason])).toEqual([
      ["line 2", "Transfers, vests, and splits are not imported from a generic CSV: they need a market value or a ratio the file does not give. Record them as a correction."],
      ["line 3", "Transfers, vests, and splits are not imported from a generic CSV: they need a market value or a ratio the file does not give. Record them as a correction."],
      ["line 4", 'The action "Reorganisation" is not recognised (an action must say buy, sell, deposit, withdrawal, dividend, interest, fee, or tax).'],
      ["line 5", 'Date "2025-13-01" is not a real date; the row is not imported.'],
      ["line 6", "The row names no instrument (no symbol or ISIN); the row is not imported."],
      ["line 7", 'Amount "ten" is not a number; the row is not imported.'],
      ["line 8", 'The currency "POUNDS" is not a currency code; the row is not imported.']
    ]);
  });

  it("holds out a row whose amount's sign contradicts its action, and keeps interest's own sign (review 2, finding 5)", () => {
    const parsed = parse(
      [
        "Date,Action,Symbol,Quantity,Amount,Currency",
        "2025-01-02,Interest,,,-3.21,GBP",
        "2025-01-03,Interest,,,0.50,GBP",
        "2025-01-04,Deposit,,,-50,GBP",
        "2025-01-05,Sell,ABC,1,-10,GBP",
        "2025-01-06,Dividend,ABC,,-1.20,GBP",
        "2025-01-07,Fee refund,,,2.00,GBP",
        "2025-01-08,Buy,ABC,1,-10,GBP",
        "2025-01-09,Account fee,,,1.50,GBP"
      ].join("\n")
    );
    expect(parsed.transactions.map((tx) => [tx.type, tx.amount])).toEqual([
      [TransactionType.INTEREST, "-3.21"],
      [TransactionType.INTEREST, "0.5"],
      [TransactionType.BUY, "-10"]
    ]);
    expect(parsed.heldOut.map((r) => [r.location, r.reason])).toEqual([
      ["line 4", 'Amount "-50" is negative, but a deposit brings cash in. The importer never changes a sign: if the row reverses a deposit, record it as a correction.'],
      ["line 5", 'Amount "-10" is negative, but a sale brings cash in. The importer never changes a sign: if the row reverses a sale, record it as a correction.'],
      ["line 6", 'Amount "-1.20" is negative, but a dividend brings cash in. The importer never changes a sign: if the row reverses a dividend, record it as a correction.'],
      ["line 7", 'The action "Fee refund" reverses or refunds an earlier movement, which the importer does not record from a generic CSV. Record it as a correction.'],
      // This file writes cash out as negative amounts (the buy), so a positive fee is not a fee.
      ["line 9", 'Amount "1.50" is positive, but a fee takes cash out and this file writes cash out as negative amounts. The importer never changes a sign: if the row is a refund, record it as a correction.']
    ]);
  });

  it("records every outflow written as a positive amount as cash out only when the file writes all outflows that way", () => {
    const parsed = parse(["Date,Action,Symbol,Quantity,Amount,Currency", "2025-01-08,Buy,ABC,1,10,GBP", "2025-01-09,Account fee,,,1.50,GBP", "2025-01-10,Withdrawal,,,5,GBP"].join("\n"));
    expect(parsed.transactions.map((tx) => [tx.type, tx.amount])).toEqual([
      [TransactionType.BUY, "-10"],
      [TransactionType.FEE, "-1.5"],
      [TransactionType.WITHDRAWAL, "-5"]
    ]);
    expect(parsed.notes).toContain("This file writes buys, withdrawals, fees, and taxes as positive amounts; they are recorded as cash out.");
  });

  it("never records an amount whose sign differs from its cell's, except an outflow in a file that writes outflows as positive amounts", () => {
    const actions = ["Buy", "Sell", "Deposit", "Withdrawal", "Dividend", "Interest", "Fee", "Tax"];
    for (const signs of [["-", "-"], ["", ""], ["-", ""]]) {
      const lines = ["Date,Action,Symbol,Quantity,Amount,Currency"];
      actions.forEach((action, index) => {
        lines.push(`2025-01-${String(index + 1).padStart(2, "0")},${action},ABC,1,${signs[0]}7,GBP`);
        lines.push(`2025-02-${String(index + 1).padStart(2, "0")},${action},ABC,1,${signs[1]}3,GBP`);
      });
      const parsed = parse(lines.join("\n"));
      const outflowsPositive = parsed.notes.some((note) => note.startsWith("This file writes buys"));
      for (const tx of parsed.transactions) {
        const cell = (tx.metadata as { csv: { columns: Record<string, string> } }).csv.columns.Amount;
        const sameSign = new Decimal(tx.amount as string).isNegative() === cell.startsWith("-");
        const outflow = ([TransactionType.BUY, TransactionType.WITHDRAWAL, TransactionType.FEE, TransactionType.TAX] as TransactionType[]).includes(tx.type);
        expect(sameSign || (outflow && outflowsPositive && !cell.startsWith("-"))).toBe(true);
      }
      expect(parsed.transactions.length + parsed.heldOut.length).toBe(actions.length * 2);
    }
  });

  it("gives identical rows without an id distinct, position-independent identities", () => {
    const header = "Date,Action,Amount,Currency";
    const a = parse([header, "2025-01-02,Deposit,10,GBP", "2025-01-02,Deposit,10,GBP"].join("\n"));
    const b = parse([header, "2025-01-01,Deposit,5,GBP", "2025-01-02,Deposit,10,GBP", "2025-01-02,Deposit,10,GBP", "2025-01-03,Deposit,7,GBP"].join("\n"));
    const keysA = a.transactions.map(computeDedupKey);
    expect(new Set(keysA).size).toBe(2);
    const keysB = new Set(b.transactions.map(computeDedupKey));
    for (const key of keysA) expect(keysB.has(key)).toBe(true);
  });

  it("numbers rows without an id by the facts their identity hashes, so two equal movements on one day at different times are both kept", () => {
    // Review 2, finding 4: the occurrence was keyed on the instant while the identity keeps only the day.
    const parsed = parse(["Date,Action,Amount,Currency", "2025-01-02 09:15:00,Deposit,100.00,GBP", "2025-01-02 14:30:00,Deposit,100.00,GBP"].join("\n"));
    expect(parsed.transactions.map((tx) => tx.stableRowKey)).toEqual(["1", "2"]);
    expect(new Set(parsed.transactions.map(computeDedupKey)).size).toBe(2);
  });

  it("never gives two rows of one file the same identity", () => {
    const header = "Date,Action,Symbol,Quantity,Price,Amount,Currency,Reference";
    const parsed = parse(
      [
        header,
        "2025-01-02 09:00:00,Deposit,,,,10,GBP,",
        "2025-01-02 10:00:00,Deposit,ABC,,,10,GBP,",
        "2025-01-02 11:00:00,Deposit,abc,,,10,GBP,",
        "2025-01-03 09:00:00,Buy,ABC,1,10,10,GBP,",
        "2025-01-03 17:00:00,Buy,abc,1,10,10,GBP,",
        "2025-01-03 18:00:00,Buy,ABC,1,9.5,10,GBP,",
        "2025-01-04,Fee,,,,1,GBP,A",
        "2025-01-04,Fee,,,,1,GBP,A"
      ].join("\n")
    );
    const keys = parsed.transactions.map(computeDedupKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("refuses a file without the core columns, and a missing account", () => {
    expect(() => parse("Date,Amount\n2025-01-01,1\n")).toThrow("The file needs a date, an action (or type), and an amount column.");
    expect(() => getFormat("generic-csv")!.parse("Date,Action,Amount\n", {})).toThrow("Choose the account this file belongs to.");
  });
});

describe("parser assumptions a self-check cannot notice (review 2, finding 10)", () => {
  const generic = (content: string, account = genericAccount) => getFormat("generic-csv")!.parse(content, { account });
  const t212 = (content: string) => getFormat("trading212-csv")!.parse(content, { account: t212Account });
  const ibkr = getFormat("ibkr-activity-statement")!;

  it("refuses a file whose slash dates are written month first, instead of reading the others with day and month swapped", () => {
    const content = ["Date,Action,Amount,Currency", "02/01/2025,Deposit,10,GBP", "01/13/2025,Deposit,10,GBP"].join("\n");
    expect(() => generic(content)).toThrow(StatementFormatError);
    expect(() => generic(content)).toThrow("01/13/2025 can only be read month first");
    // Day first, as the importer reads it, stays readable; a date impossible either way only holds its row out.
    const fine = generic(["Date,Action,Amount,Currency", "02/01/2025,Deposit,10,GBP", "13/01/2025,Deposit,10,GBP", "32/13/2025,Deposit,10,GBP"].join("\n"));
    expect(fine.transactions.map((tx) => tx.tradeDate.toISOString().slice(0, 10))).toEqual(["2025-01-02", "2025-01-13"]);
    expect(fine.heldOut).toHaveLength(1);
  });

  it("holds out a row whose cell count differs from the header's", () => {
    const parsed = generic(["Date,Action,Amount,Currency,Reference", "2025-01-02,Deposit,1,000.00,GBP,R-1", "2025-01-03,Deposit,10,GBP,R-2", "2025-01-04,Deposit,12"].join("\n"));
    expect(parsed.transactions.map((tx) => tx.externalId)).toEqual(["R-2"]);
    expect(parsed.heldOut.map((r) => [r.location, r.reason])).toEqual([
      ["line 2", "The row has 6 cells but the header has 5, so its values may sit under the wrong columns (an unquoted comma) or be cut short; the row is not imported."],
      ["line 4", "The row has 3 cells but the header has 5, so its values may sit under the wrong columns (an unquoted comma) or be cut short; the row is not imported."]
    ]);
    const header = T212.split("\n")[0];
    const cut = t212([header, "Deposit,2025-01-02 09:00:00,,,,,DEP-X,,,,,,,20"].join("\n"));
    expect(cut.transactions).toEqual([]);
    expect(cut.heldOut[0].reason).toContain("The row has 14 cells but the header has 21");
  });

  it("never takes an amount's currency from the price's: the account's, or the row is held out when they differ", () => {
    const parsed = generic(
      ["Date,Action,Symbol,Quantity,Price,Price currency,Amount", "2025-01-02,Buy,ABC,1,10,GBP,10", "2025-01-03,Buy,XYZ,1,12,USD,10", "2025-01-04,Deposit,,,,,100"].join("\n")
    );
    expect(parsed.transactions.map((tx) => [tx.type, tx.currency, tx.price ?? null])).toEqual([
      [TransactionType.BUY, "GBP", "10"],
      [TransactionType.DEPOSIT, "GBP", null]
    ]);
    expect(parsed.heldOut.map((r) => r.reason)).toEqual([
      "The price is in USD and the file gives no currency for the amount, which may then be in USD or in the account's GBP; add an amount currency column. The row is not imported."
    ]);
    expect(() => generic("Date,Action,Amount\n2025-01-04,Deposit,100\n", { ...genericAccount, currency: undefined })).not.toThrow();
    expect(generic("Date,Action,Amount\n2025-01-04,Deposit,100\n", { ...genericAccount, currency: undefined }).heldOut[0].reason).toBe(
      "The file gives no currency for the amount and the account has none; add an amount currency column. The row is not imported."
    );
  });

  it("reads GBp as pence, never as pounds", () => {
    const parsed = generic(["Date,Action,Symbol,Quantity,Price,Price currency,Amount,Amount currency", "2025-01-02,Buy,ABC,10,250.5,GBp,25.05,GBP", "2025-01-03,Dividend,ABC,,,,120,GBp"].join("\n"));
    expect(parsed.transactions.map((tx) => [tx.type, tx.currency, tx.price ?? null, tx.amount])).toEqual([
      [TransactionType.BUY, "GBP", "2.505", "-25.05"],
      [TransactionType.DIVIDEND, "GBX", null, "120"]
    ]);
    expect(parsed.transactions[0].instrument?.currency).toBe("GBX");
  });

  it("refuses a file with two columns for one field instead of falling back from one to the other", () => {
    expect(() => generic("Date,Action,Total,Value,Currency\n2025-01-02,Deposit,,10,GBP\n")).toThrow(
      "The file has more than one column for the amount (Total, Value). Remove all but one, so the importer never has to choose between them."
    );
  });

  it("holds out a quantity or price with more than twelve decimal places instead of rounding it", () => {
    const parsed = generic(["Date,Action,Symbol,Quantity,Price,Amount,Currency", "2025-01-02,Buy,ABC,0.1234567890123,10,1.23,GBP", "2025-01-03,Buy,ABC,1,10.0000000000001,10,GBP", "2025-01-04,Buy,ABC,1,10.000000000001,10,GBP"].join("\n"));
    expect(parsed.transactions.map((tx) => tx.price)).toEqual(["10.000000000001"]);
    expect(parsed.heldOut.map((r) => r.reason)).toEqual([
      'Quantity "0.1234567890123" has more than 12 decimal places, which the ledger cannot store exactly; the row is not imported.',
      'Price "10.0000000000001" has more than 12 decimal places, which the ledger cannot store exactly; the row is not imported.'
    ]);
    const header = T212.split("\n")[0];
    const pence = t212([header, "Market buy,2025-01-06 08:15:00,GB00SAMPLE09,SMPL,Sample,,ORD-P,1,2500.00000000001,GBX,1,,,25.00,GBP,,,,,,"].join("\n"));
    expect(pence.heldOut[0].reason).toBe("Price / share in pounds (2500.00000000001 GBX divided by 100) has more than 12 decimal places, which the ledger cannot store exactly; the row is not imported.");
  });

  it("reads Interactive Brokers times in the zone it is given, and refuses a zone it does not know", () => {
    const eastern = ibkr.parse(IBKR_Q1, {});
    const london = ibkr.parse(IBKR_Q1, { timeZone: "Europe/London" });
    const trade = (parsed: typeof eastern) => parsed.transactions.find((tx) => tx.type === TransactionType.BUY)!;
    expect(trade(london).tradeDate.getTime() - trade(eastern).tradeDate.getTime()).toBe(-5 * 3600 * 1000);
    expect(trade(london).externalId).toBe(trade(eastern).externalId);
    expect(london.evidence[0].asOf.toISOString()).toBe("2025-03-31T22:59:59.000Z");
    expect(() => ibkr.parse(IBKR_Q1, { timeZone: "Mars/Olympus" })).toThrow('"Mars/Olympus" is not a time zone');
    expect(ibkr.defaultTimeZone).toBe("America/New_York");
    expect(getFormat("generic-csv")!.defaultTimeZone).toBeNull();
  });

  it("holds out an Interactive Brokers row whose cell count differs from its section's header", () => {
    const content = IBKR_Q1.replace(/^(Interest,Data,GBP,[^\n]*)$/m, "$1,extra");
    const parsed = ibkr.parse(content, {});
    expect(parsed.heldOut.map((r) => r.location)).toContain("Interest, row 1");
    expect(parsed.heldOut.find((r) => r.location === "Interest, row 1")?.reason).toContain("cells but the section's header has");
    expect(parsed.check!(parsed.transactions).passed).toBe(false);
  });
});

describe("instrument text at the format boundary (review 2, finding 3)", () => {
  const generic = (content: string) => getFormat("generic-csv")!.parse(content, { account: genericAccount });

  it("holds out a row whose symbol, ISIN, or name is not of its shape, and never reads a description as a name", () => {
    const parsed = generic(
      [
        "Date,Action,Instrument,ISIN,Description,Quantity,Amount,Currency",
        "2025-01-02,Buy,Some free text here,XS0000000AB5,My notes about this holding,1,10,GBP",
        "2025-01-03,Buy,ABC,Not an ISIN at all,,1,10,GBP",
        "2025-01-04,Buy,ABC,XS0000000AB1,,1,10,GBP",
        "2025-01-05,Buy,ABC,xs0000000ab5,Private description,1,10,GBP"
      ].join("\n")
    );
    expect(parsed.heldOut.map((r) => r.reason)).toEqual([
      'The symbol "Some free text here" is not a ticker (letters and digits, at most 24 characters); the row is not imported.',
      'The ISIN "NOT AN ISIN AT ALL" is not a valid ISIN (12 characters ending in a check digit that agrees); the row is not imported.',
      'The ISIN "XS0000000AB1" is not a valid ISIN (12 characters ending in a check digit that agrees); the row is not imported.'
    ]);
    expect(parsed.transactions.map((tx) => tx.instrument)).toEqual([{ name: undefined, symbol: "ABC", isin: "XS0000000AB5", currency: "GBP", aliases: [] }]);
    expect(parsed.notes).toContain("Column not read: Description.");
  });

  it("holds out a name longer than an instrument's name can be", () => {
    const parsed = generic(["Date,Action,Symbol,Name,Quantity,Amount,Currency", `2025-01-02,Buy,ABC,${"N".repeat(121)},1,10,GBP`].join("\n"));
    expect(parsed.heldOut[0].reason).toBe("The instrument name is longer than 120 characters or contains control characters; the row is not imported.");
  });

  it("holds out a Trading 212 row with an ISIN whose check digit does not agree", () => {
    const header = T212.split("\n")[0];
    const parsed = getFormat("trading212-csv")!.parse([header, "Market buy,2025-01-03 14:31:05,US99999XMP10,XMPL,Example Corp,,ORD-1,1,200.00,USD,1.25,,,160.00,GBP,,,,,,"].join("\n"), { account: t212Account });
    expect(parsed.transactions).toEqual([]);
    expect(parsed.heldOut[0].reason).toContain('The ISIN "US99999XMP10" is not a valid ISIN');
  });

  it("holds out an Interactive Brokers trade whose symbol is not a ticker", () => {
    const content = IBKR_Q1.replaceAll("XMPL", "XMPL is a free text name");
    const parsed = getFormat("ibkr-activity-statement")!.parse(content, {});
    expect(parsed.transactions.some((tx) => tx.instrument?.symbol?.startsWith("XMPL"))).toBe(false);
    expect(parsed.heldOut.some((r) => r.reason.startsWith('The symbol "XMPL is a free text name" is not a ticker'))).toBe(true);
  });
});

describe("Interactive Brokers activity statements through the registry", () => {
  const format = getFormat("ibkr-activity-statement")!;

  it("names its account, and turns every cash-moving row into a ledger row", () => {
    const parsed = format.parse(IBKR_Q1, { accountType: "GIA" });
    expect(parsed.accounts).toEqual([
      { institutionSlug: "ibkr", durableKey: "num:U9000001", name: "Interactive Brokers U9000001", accountType: "GIA", brokerAccountRef: "U9000001", currency: "GBP" }
    ]);
    expect(parsed.period).toEqual({ from: "2025-01-01", to: "2025-03-31" });
    expect(parsed.transactions.map((tx) => [tx.type, tx.amount, tx.currency])).toEqual([
      [TransactionType.DEPOSIT, "10000", "GBP"],
      [TransactionType.FX, "-4000", "GBP"],
      [TransactionType.FX, "5000", "USD"],
      [TransactionType.FEE, "-2", "GBP"],
      [TransactionType.BUY, "-4001", "USD"],
      [TransactionType.BUY, "-2503", "GBP"],
      [TransactionType.INTEREST, "4.2", "GBP"],
      [TransactionType.DIVIDEND, "10", "USD"],
      [TransactionType.TAX, "-1.5", "USD"],
      [TransactionType.FEE, "-5", "GBP"],
      [TransactionType.SELL, "1049", "USD"],
      [TransactionType.WITHDRAWAL, "-500", "GBP"],
      [TransactionType.TAX, "-1", "GBP"]
    ]);
    expect(parsed.periodTotals.map((tx) => tx.amount)).toEqual(["-1"]);
    expect(parsed.opening).toEqual([{ accountKey: "ibkr:num:U9000001", hasCash: false, hasPositions: false }]);
  });

  it("passes its self-check, and states its ending positions and cash as evidence", () => {
    const parsed = format.parse(IBKR_Q1, {});
    const check = parsed.check!(parsed.transactions);
    expect(check.passed).toBe(true);
    expect(check.figures.map((f) => [f.kind, f.label, f.opening.toFixed(), f.computed.toFixed(), f.reported.toFixed(), f.ok])).toEqual([
      ["cash", "GBP", "0", "2993.2", "2993.2", true],
      ["cash", "USD", "0", "2056.5", "2056.5", true],
      ["position", "SMPL", "0", "100", "100", true],
      ["position", "XMPL", "0", "15", "15", true]
    ]);
    expect(parsed.evidence).toHaveLength(1);
    const [evidence] = parsed.evidence;
    expect(evidence.asOf.toISOString()).toBe("2025-04-01T03:59:59.000Z"); // 23:59:59 New York time on the last day
    expect(evidence.positions?.map((p) => [p.instrument.symbol, p.quantity, p.marketValue, p.currency])).toEqual([
      ["SMPL", "100", "2600", "GBP"],
      ["XMPL", "15", "3075", "USD"]
    ]);
    expect(evidence.cash).toEqual([
      { currency: "GBP", balance: "2993.2" },
      { currency: "USD", balance: "2056.5" }
    ]);
    // The evidence names each instrument exactly as the trades do, so both resolve to one instrument.
    expect(evidence.positions![1].instrument).toEqual(parsed.transactions.find((tx) => tx.instrument?.symbol === "XMPL")!.instrument);
  });

  it("holds out an unknown section and reports detail rows it does not import as separate rows", () => {
    const parsed = format.parse(IBKR_Q1, {});
    expect(parsed.heldOut).toEqual([
      { location: "Broker Notices, row 1", reason: 'The section "Broker Notices" is not understood by this importer.', text: "Synthetic notice about a change of terms" }
    ]);
    expect(parsed.notes).toEqual([
      "1 Trades Trade rows (detail of an Order row) are not separate ledger rows.",
      "1 Trades ClosedLot rows (detail of an Order row) are not separate ledger rows."
    ]);
  });

  it("runs the self-check on exactly the rows given, naming the figure that disagrees", () => {
    const parsed = format.parse(IBKR_Q1, {});
    const withoutTotal = parsed.transactions.filter((tx) => !parsed.periodTotals.includes(tx));
    const check = parsed.check!(withoutTotal);
    expect(check.passed).toBe(false);
    expect(check.figures.filter((f) => !f.ok).map((f) => [f.label, f.computed.toFixed(), f.reported.toFixed()])).toEqual([["GBP", "2994.2", "2993.2"]]);
    expect(check.problems).toEqual([]);
  });

  it("fails its self-check when a corporate action changes a position, and holds the action out", () => {
    const content = IBKR_FEB_JUN.replace("Open Positions,Data,Summary,Stocks,GBP,SMPL,100,", "Open Positions,Data,Summary,Stocks,GBP,SMPL,200,").concat(
      "Corporate Actions,Header,Asset Category,Currency,Report Date,Date/Time,Description,Quantity,Proceeds,Value,Realized P/L,Code\n",
      'Corporate Actions,Data,Stocks,GBP,2025-05-20,"2025-05-19, 20:25:00",SMPL(GB00SAMPLE09) Split 2 for 1 (SMPL, SAMPLE HOLDINGS PLC, GB00SAMPLE09),100,0,0,0,\n'
    );
    const parsed = format.parse(content, {});
    const check = parsed.check!(parsed.transactions);
    expect(check.passed).toBe(false);
    expect(check.figures.filter((f) => !f.ok).map((f) => [f.kind, f.label, f.computed.toFixed(), f.reported.toFixed()])).toEqual([["position", "SMPL", "100", "200"]]);
    expect(parsed.heldOut.map((r) => r.location)).toEqual(["Corporate Actions, row 1"]);
    // The broker's own report is still evidence: what reconciliation compares with.
    expect(parsed.evidence[0].positions?.find((p) => p.instrument.symbol === "SMPL")?.quantity).toBe("200");
  });

  it("does not store an incomplete position list as complete evidence", () => {
    const content = IBKR_Q1.replace("Open Positions,Total,,Stocks,,,,,,,,,,", "Open Positions,Data,Summary,Equity and Index Options,USD,XMPL 250620C00200000,1,100,1,100,1,100,0,");
    const parsed = format.parse(content, {});
    expect(parsed.evidence[0].positions).toBeNull();
    expect(parsed.evidence[0].cash).not.toBeNull();
    expect(parsed.evidence[0].note).toContain("not stored as complete evidence");
    expect(parsed.heldOut.map((r) => r.reason)).toContain(
      'The option "XMPL 250620C00200000" is not described in Financial Instrument Information, so its contract size is not known; the row is not imported.'
    );
  });

  it("states its opening balances as complete only when the statement states them", () => {
    const opening = (content: string) => format.parse(content, {}).openingBalances![0];
    expect(opening(IBKR_Q1)).toMatchObject({ cashComplete: true, positionsComplete: true });

    // No Starting Cash for USD: the USD opening is left out and the cash is not complete.
    const noUsdStart = opening(IBKR_Q1.replace("Cash Report,Data,Starting Cash,USD,0,0,0\n", ""));
    expect(noUsdStart).toMatchObject({ cash: [{ currency: "GBP", balance: "0" }], cashComplete: false });

    // No Mark-to-Market section, or one with an unreadable row: the opening positions are unknown, not none.
    const noPrior = IBKR_Q1.split("\n").filter((line) => !line.startsWith("Mark-to-Market")).join("\n");
    expect(opening(noPrior)).toMatchObject({ positions: [], positionsComplete: false });
    expect(opening(IBKR_Q1.replace("Mark-to-Market Performance Summary,Data,Stocks,SMPL,0,100,", "Mark-to-Market Performance Summary,Data,Stocks,SMPL,,100,"))).toMatchObject({ positionsComplete: false });
  });

  it("stores no cash evidence when a currency's ending cash is not stated", () => {
    const parsed = format.parse(IBKR_Q1.replace("Cash Report,Data,Ending Cash,USD,2056.5,2056.5,0\n", ""), {});
    expect(parsed.evidence[0].cash).toBeNull();
    expect(parsed.evidence[0].note).toBe("The Cash Report does not state every currency's ending cash in a row that could be read, so no cash is stored as evidence.");
    const check = parsed.check!(parsed.transactions);
    expect(check.passed).toBe(false);
    expect(check.figures.find((f) => f.label === "USD")?.ok).toBe(false);
  });

  it("does not pass a self-check that compared nothing: a statement with no cash and no positions could not be checked", () => {
    const header = IBKR_Q1.split("\n").filter((line) => line.startsWith("Statement,") || line.startsWith("Account Information,")).join("\n");
    const parsed = format.parse(header, {});
    const check = parsed.check!(parsed.transactions);
    expect(check.figures).toEqual([]);
    expect(check.passed).toBe(false);
    expect(check.problems).toEqual([
      "The statement states no cash balances and no positions, so its rows could not be checked against it (the self-check could not be made)"
    ]);
    expect(parsed.evidence).toEqual([]);
  });

  it("refuses a statement that covers several accounts", () => {
    const content = IBKR_Q1.replace("Deposits & Withdrawals,Header,Currency,", "Deposits & Withdrawals,Header,Account,Currency,");
    expect(() => format.parse(content, {})).toThrow("This statement covers several accounts. Download one activity statement per account and upload each.");
  });

  it("reports a column it does not know in a section it reads", () => {
    const content = IBKR_Q1.replace("Interest,Header,Currency,Date,Description,Amount", "Interest,Header,Currency,Date,Description,Amount,Mystery");
    expect(format.parse(content, {}).notes).toContain("Column not read: Interest: Mystery.");
  });
});
