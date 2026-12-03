import { describe, expect, it } from "vitest";
import { TransactionType } from "@prisma/client";
import {
  buildHargreavesLedger,
  parseHargreavesHistory,
  parseHargreavesProfile,
  planHargreavesImport,
  type HargreavesOptions
} from "@/lib/import/hargreaves";

const account = { institutionSlug: "hargreaves_lansdown", durableKey: "main", name: "Broker test", currency: "GBP" };
const TECH = "GB00AAAAAAA6";
const BOND = "GB00BBBBBBB2";
const TINY = "GB00CCCCCCC8";
const funds = {
  [TECH]: { name: "Tech Index C Acc", statementNames: ["Tech Index Trust Class C - Accumulation (GBP)"] },
  [BOND]: { name: "Bond Z Acc", statementNames: ["Bond Fund Class Z - Accumulation (GBP)"] },
  [TINY]: { name: "Tiny Companies B Acc", statementNames: ["Tiny Companies Class B - Accumulation (GBP)"] }
};

const HEAD = ["Portfolio Summary", "Client Name:,A N Other", "Client Number:,9876543", "Valuation as at,05-03-2025 10:00", "", "Trade date,Settle date,Reference,Description,Unit cost (p),Quantity,Value (£)"];
const row = (...cells: string[]) => cells.map((cell) => `"${cell}"`).join(",");
const file = (...rows: string[]) => [...HEAD, ...rows].join("\n");

const TECH_NAME = funds[TECH].statementNames[0];
const BOND_NAME = funds[BOND].statementNames[0];
const TINY_NAME = funds[TINY].statementNames[0];

/**
 * The account opens holding 1,000 Tech, 500 Bond, and a sliver of Tiny. Newest first, as the
 * site writes it: a quantity below one without its zero, a quantity with a thousands comma,
 * a rebate and the purchase made with it, a sale to pay fees, and two equal fees on one day.
 */
const FIRST = file(
  row("03/03/2025", "03/03/2025", "MANAGE FEE", "HL Stocks & Shares ISA To A/C 01C0987654320", "n/a", "n/a", "-1.00"),
  row("03/03/2025", "03/03/2025", "MANAGE FEE", "HL Stocks & Shares ISA To A/C 01C0987654320", "n/a", "n/a", "-1.00"),
  row("28/02/2025", "05/03/2025", "S100000005", `${BOND_NAME} Fee Sale - 1 @  200.000000`, "200.000000", "1.000000", "2.00"),
  row("10/02/2025", "14/02/2025", "B100000004", `${TECH_NAME} 2.5 @  200.000000`, "200.000000", "2.500000", "-5.00"),
  row("08/02/2025", "08/02/2025", "URIAAAAAAA", "Unit Rebate Re-Investment Tech Index Trust (", "n/a", "n/a", "5.00"),
  row("09/01/2025", "09/01/2025", "INTEREST", "Interest From 10/12/2024 TO 09/01/2025", "n/a", "n/a", "0.25"),
  row("06/01/2025", "10/01/2025", "B100000003", `${BOND_NAME} 1100 @  200.000000`, "200.000000", "1,100.000000", "-2200.00"),
  row("06/01/2025", "09/01/2025", "S100000002", `${TECH_NAME} 1000 @  219.980000`, "219.980000", "1,000.000000", "2199.80"),
  row("06/01/2025", "08/01/2025", "S100000001", `${TINY_NAME} .016 @  1250.000000`, "1250.000000", "0.016000", "0.20")
);

const options: HargreavesOptions = {
  account,
  clientNumber: "9876543",
  funds,
  dealingCharges: [{ from: "2025-04-01", amount: "1.95" }],
  opening: {
    date: "2025-01-06",
    evidence: "test",
    holdings: [
      { isin: TECH, units: "1000", pricePence: "220", priceSource: "dealt that day" },
      { isin: TINY, units: "0.016", pricePence: "1250", priceSource: "dealt that day" },
      { isin: BOND, units: "500", pricePence: "200", priceSource: "dealt that day" }
    ]
  },
  closing: { date: "2025-03-05", cash: "0.25", evidence: "test", holdings: [{ isin: TECH, units: "2.5" }, { isin: BOND, units: "1599" }] }
};

const read = (text: string, extra: Partial<HargreavesOptions> = {}) => parseHargreavesHistory(text, { ...options, ...extra });
const build = (texts: string[], extra: Partial<HargreavesOptions> = {}) =>
  buildHargreavesLedger(
    texts.map((text) => read(text, extra)),
    { ...options, ...extra }
  );
const time = (value: Date) => value.toISOString().slice(0, 19);

describe("parseHargreavesHistory", () => {
  it("reads every kind of row, oldest first", () => {
    const parsed = read(FIRST);
    expect(parsed.problems).toEqual([]);
    expect(parsed).toMatchObject({ clientNumber: "9876543", generated: "05-03-2025 10:00", from: "2025-01-06", to: "2025-03-03" });
    expect(parsed.rows.map((entry) => `${entry.tradeDate} ${entry.kind} ${entry.reference}`)).toEqual([
      "2025-01-06 SELL S100000001",
      "2025-01-06 SELL S100000002",
      "2025-01-06 BUY B100000003",
      "2025-01-09 INTEREST INTEREST",
      "2025-02-08 REBATE URIAAAAAAA",
      "2025-02-10 BUY B100000004",
      "2025-02-28 SELL S100000005",
      "2025-03-03 FEE MANAGE FEE",
      "2025-03-03 FEE MANAGE FEE"
    ]);
    const [tiny, , bond] = parsed.rows;
    expect(tiny).toMatchObject({ isin: TINY, settleDate: "2025-01-08", feeSale: false });
    expect(tiny.units?.toFixed()).toBe("0.016");
    expect(bond.units?.toFixed()).toBe("1100");
    expect(bond.value.toFixed(2)).toBe("-2200.00");
    expect(parsed.rows[4]).toMatchObject({ kind: "REBATE", isin: TECH });
    expect(parsed.rows[6]).toMatchObject({ kind: "SELL", isin: BOND, feeSale: true });
  });

  it("carries a dealing charge in force as the deal's fee and refuses any other difference", () => {
    const charged = file(
      row("02/04/2025", "07/04/2025", "B100000007", `${TECH_NAME} 10 @  200.000000`, "200.000000", "10.000000", "-21.95"),
      row("02/04/2025", "07/04/2025", "S100000006", `${BOND_NAME} 10 @  200.000000`, "200.000000", "10.000000", "18.05")
    );
    const parsed = read(charged);
    expect(parsed.problems).toEqual([]);
    expect(parsed.rows.map((entry) => entry.charge?.toFixed(2))).toEqual(["1.95", "1.95"]);

    const early = read(file(row("31/03/2025", "03/04/2025", "B100000008", `${TECH_NAME} 10 @  200.000000`, "200.000000", "10.000000", "-21.95")));
    expect(early.rows).toEqual([]);
    expect(early.problems).toEqual([expect.stringContaining("differs from units times price by 1.95")]);
    const wrong = read(file(row("02/04/2025", "07/04/2025", "S100000009", `${BOND_NAME} 10 @  200.000000`, "200.000000", "10.000000", "19.50")));
    expect(wrong.problems).toEqual([expect.stringContaining("differs from units times price by 0.50")]);
  });

  it("reports what it does not recognise instead of skipping it", () => {
    const parsed = read(
      file(
        row("03/03/2025", "03/03/2025", "TRANSFER", "Something new", "n/a", "n/a", "100.00"),
        row("03/03/2025", "03/03/2025", "B100000010", "Unknown Fund Class A - Accumulation (GBP) 1 @  100.000000", "100.000000", "1.000000", "-1.00"),
        row("03/03/2025", "03/03/2025", "B100000011", `${TECH_NAME} 2 @  100.000000`, "100.000000", "3.000000", "-2.00"),
        row("03/03/2025", "03/03/2025", "S100000012", `${TECH_NAME} 2 @  100.000000`, "100.000000", "2.000000", "-2.00"),
        row("31/02/2025", "03/03/2025", "INTEREST", "Interest", "n/a", "n/a", "1.00"),
        row("03/03/2025", "03/03/2025", "URIZZZZZZZ", "Unit Rebate Re-Investment Other Fund (", "n/a", "n/a", "1.00"),
        row("03/03/2025", "03/03/2025", "MANAGE FEE", "HL Stocks & Shares ISA", "n/a", "n/a", "1.00")
      )
    );
    expect(parsed.rows).toEqual([]);
    expect(parsed.problems).toEqual([
      expect.stringContaining('the reference "TRANSFER" is not one this reader knows'),
      expect.stringContaining('the fund "Unknown Fund Class A - Accumulation (GBP)" is not in the profile'),
      expect.stringContaining("the description's units or price differ from the columns'"),
      expect.stringContaining("a sale with money going out"),
      expect.stringContaining("a date is not dd/mm/yyyy"),
      expect.stringContaining("the rebate's fund (SEDOL ZZZZZZZ) is not in the profile"),
      expect.stringContaining("a management fee that is not money going out")
    ]);
    expect(read("Portfolio Summary\nnothing here").problems).toEqual([expect.stringContaining("no row of column names")]);
  });
});

describe("buildHargreavesLedger", () => {
  it("opens with a deposit and a purchase of each fund, then follows the history's cash", () => {
    const ledger = build([FIRST]);
    expect(ledger.problems).toEqual([]);
    // 1000 x 2.20 + 0.016 x 12.50 + 500 x 2.00
    expect(ledger.openingValue.toFixed(2)).toBe("3200.20");
    expect(ledger.opening.map((tx) => [tx.type, time(tx.tradeDate), tx.amount, tx.quantity ?? null, tx.price ?? null, tx.externalId])).toEqual([
      [TransactionType.DEPOSIT, "2025-01-06T08:00:00", "3200.20", null, null, "hl:9876543:opening:2025-01-06:deposit"],
      [TransactionType.BUY, "2025-01-06T08:00:01", "-2200.00", "1000", "2.2", `hl:9876543:opening:2025-01-06:${TECH}`],
      [TransactionType.BUY, "2025-01-06T08:00:02", "-1000.00", "500", "2", `hl:9876543:opening:2025-01-06:${BOND}`],
      [TransactionType.BUY, "2025-01-06T08:00:03", "-0.20", "0.016", "12.5", `hl:9876543:opening:2025-01-06:${TINY}`]
    ]);
    expect(ledger.opening[1].metadata).toMatchObject({ hargreaves: { priceSource: "dealt that day", evidence: "test" } });

    const rows = ledger.perFile[0];
    expect(rows.map((tx) => [tx.type, time(tx.tradeDate), tx.amount, tx.externalId])).toEqual([
      [TransactionType.SELL, "2025-01-06T12:10:00", "0.20", "hl:9876543:deal:S100000001"],
      [TransactionType.SELL, "2025-01-06T12:10:01", "2199.80", "hl:9876543:deal:S100000002"],
      [TransactionType.BUY, "2025-01-06T12:20:00", "-2200.00", "hl:9876543:deal:B100000003"],
      [TransactionType.INTEREST, "2025-01-09T12:05:00", "0.25", "hl:9876543:2025-01-09:INTEREST:INTEREST:0.25:1"],
      [TransactionType.DIVIDEND, "2025-02-08T12:00:00", "5.00", "hl:9876543:2025-02-08:REBATE:URIAAAAAAA:5.00:1"],
      [TransactionType.BUY, "2025-02-10T12:20:00", "-5.00", "hl:9876543:deal:B100000004"],
      [TransactionType.SELL, "2025-02-28T12:10:00", "2.00", "hl:9876543:deal:S100000005"],
      [TransactionType.FEE, "2025-03-03T12:30:00", "-1.00", "hl:9876543:2025-03-03:FEE:MANAGE FEE:-1.00:1"],
      [TransactionType.FEE, "2025-03-03T12:30:01", "-1.00", "hl:9876543:2025-03-03:FEE:MANAGE FEE:-1.00:2"]
    ]);
    expect(rows[1]).toMatchObject({ quantity: "1000", price: "2.1998", fees: "0.00", instrument: { isin: TECH, name: "Tech Index C Acc" } });
    expect(rows[1].settleDate?.toISOString().slice(0, 10)).toBe("2025-01-09");
    expect(rows[4]).toMatchObject({ instrument: { isin: TECH }, description: "Unit rebate on Tech Index C Acc" });
    expect(rows[6].description).toBe("Sell to pay fees Bond Z Acc");
    // Nothing is deposited or withdrawn after the opening.
    expect(rows.some((tx) => tx.type === TransactionType.DEPOSIT || tx.type === TransactionType.WITHDRAWAL)).toBe(false);

    expect(ledger.cash.toFixed(2)).toBe("0.25");
    expect(ledger.lowestCash).toMatchObject({ date: "2025-01-06" });
    expect(ledger.lowestCash?.balance.toFixed(2)).toBe("0.00");
    expect(ledger.holdings.map((holding) => `${holding.isin} ${holding.units.toFixed()}`)).toEqual([`${TECH} 2.5`, `${BOND} 1599`]);
  });

  it("puts a dealing charge in the deal's fees and leaves the amount as the history's value", () => {
    const charged = file(row("02/04/2025", "07/04/2025", "S100000006", `${BOND_NAME} 10 @  200.000000`, "200.000000", "10.000000", "18.05"));
    const ledger = build([FIRST, charged], { closing: { ...options.closing!, cash: "18.30", holdings: [{ isin: TECH, units: "2.5" }, { isin: BOND, units: "1589" }] } });
    expect(ledger.problems).toEqual([expect.stringContaining("the files run to 2025-04-02, after the closing on 2025-03-05")]);
    expect(ledger.perFile[1][0]).toMatchObject({ type: TransactionType.SELL, amount: "18.05", fees: "1.95", price: "2" });
  });

  it("loads a row two files share once, and keeps a loaded row's identity when its day gains a row", () => {
    const later = file(
      row("03/03/2025", "06/03/2025", "S100000020", `${BOND_NAME} 1 @  200.000000`, "200.000000", "1.000000", "2.00"),
      row("03/03/2025", "03/03/2025", "MANAGE FEE", "HL Stocks & Shares ISA To A/C 01C0987654320", "n/a", "n/a", "-0.50"),
      row("03/03/2025", "03/03/2025", "MANAGE FEE", "HL Stocks & Shares ISA To A/C 01C0987654320", "n/a", "n/a", "-1.00"),
      row("03/03/2025", "03/03/2025", "MANAGE FEE", "HL Stocks & Shares ISA To A/C 01C0987654320", "n/a", "n/a", "-1.00"),
      row("28/02/2025", "05/03/2025", "S100000005", `${BOND_NAME} Fee Sale - 1 @  200.000000`, "200.000000", "1.000000", "2.00")
    );
    const before = build([FIRST]);
    const ledger = build([FIRST, later], { closing: { ...options.closing!, cash: "1.75", holdings: [{ isin: TECH, units: "2.5" }, { isin: BOND, units: "1598" }] } });
    expect(ledger.problems).toEqual([]);
    expect(ledger.repeated).toBe(3);
    expect(ledger.perFile[0]).toEqual(before.perFile[0]);
    expect(ledger.perFile[1].map((tx) => [tx.type, time(tx.tradeDate), tx.amount])).toEqual([
      [TransactionType.SELL, "2025-03-03T12:10:00", "2.00"],
      [TransactionType.FEE, "2025-03-03T12:30:02", "-0.50"]
    ]);
  });

  it("refuses files that do not reach the closing", () => {
    const missing = build([FIRST], { closing: { ...options.closing!, cash: "10.25", holdings: [{ isin: TECH, units: "2.5" }, { isin: BOND, units: "1500" }, { isin: TINY, units: "1" }] } });
    expect(missing.problems).toEqual([
      "cash ends at 0.25, the closing has 10.25",
      expect.stringContaining(`${BOND} (Bond Z Acc) ends at 1599 units, the closing has 1500`),
      expect.stringContaining(`${TINY} (Tiny Companies B Acc) ends at 0 units, the closing has 1`)
    ]);
  });

  it("refuses an opening that cannot fund what the history sells or spends", () => {
    const thin = build([FIRST], { opening: { ...options.opening!, holdings: [{ isin: TECH, units: "1000", pricePence: "220", priceSource: "dealt that day" }] } });
    expect(thin.problems).toEqual(
      expect.arrayContaining([
        expect.stringContaining(`${TINY} (Tiny Companies B Acc) falls to -0.016 units on 2025-01-06`),
        expect.stringContaining(`${BOND} (Bond Z Acc) ends at 1099 units, the closing has 1599`)
      ])
    );
    const none = build([FIRST], { opening: undefined });
    expect(none.opening).toEqual([]);
    expect(none.problems).toEqual(expect.arrayContaining([expect.stringContaining(`${TECH} (Tech Index C Acc) falls to -1000 units on 2025-01-06`)]));

    const overspent = file(row("06/01/2025", "10/01/2025", "B100000003", `${BOND_NAME} 1100 @  200.000000`, "200.000000", "1,100.000000", "-2200.00"));
    expect(build([overspent], { closing: undefined }).problems).toEqual([expect.stringContaining("cash ends 2025-01-06 at -2200.00")]);
  });

  it("refuses another client's file, a late opening, and a reference on two deals", () => {
    const other = FIRST.replace("Client Number:,9876543", "Client Number:,1111111");
    expect(build([other]).problems).toEqual(expect.arrayContaining(["a file is of client 1111111, not of 9876543"]));
    expect(build([FIRST], { opening: { ...options.opening!, date: "2025-01-07" } }).problems).toEqual(
      expect.arrayContaining(["the opening is dated 2025-01-07, after the first row on 2025-01-06"])
    );
    const reused = file(
      row("11/02/2025", "14/02/2025", "B100000004", `${TECH_NAME} 3 @  200.000000`, "200.000000", "3.000000", "-6.00"),
      row("10/02/2025", "14/02/2025", "B100000004", `${TECH_NAME} 2.5 @  200.000000`, "200.000000", "2.500000", "-5.00")
    );
    expect(build([reused], { opening: undefined, closing: undefined }).problems).toEqual(expect.arrayContaining(["reference B100000004 is on two different deals"]));
  });
});

describe("the units and prices the ledger can store", () => {
  it("refuses a deal whose price in pounds would need more than twelve decimal places", () => {
    const fine = read(file(row("10/02/2025", "14/02/2025", "B100000030", `${TECH_NAME} 2 @  100.1234567891`, "100.1234567891", "2.000000", "-2.00")));
    expect(fine.problems).toEqual([]);
    const tooFine = read(file(row("10/02/2025", "14/02/2025", "B100000031", `${TECH_NAME} 2 @  100.12345678912`, "100.12345678912", "2.000000", "-2.00")));
    expect(tooFine.rows).toEqual([]);
    expect(tooFine.problems).toEqual([expect.stringContaining("more than 12 decimal places")]);
  });

  it("refuses an opening holding with more places than the ledger stores", () => {
    const ledger = build([FIRST], {
      opening: { ...options.opening!, holdings: [...options.opening!.holdings.slice(1), { isin: TECH, units: "1000.0000000000001", pricePence: "220", priceSource: "dealt that day" }] }
    });
    expect(ledger.problems).toEqual(expect.arrayContaining([expect.stringContaining(`opening fund ${TECH}: the units or the price in pounds has more than 12 decimal places`)]));
  });
});

const PROFILE = {
  account: { institutionSlug: "hargreaves_lansdown", institutionName: "Hargreaves Lansdown", durableKey: "isa", name: "Test ISA", accountType: "ISA", currency: "GBP" },
  clientNumber: "9876543",
  funds,
  dealingCharges: options.dealingCharges,
  opening: options.opening,
  closing: options.closing
};

describe("parseHargreavesProfile", () => {
  it("reads the predecessor's profile format", () => {
    const read = parseHargreavesProfile(JSON.stringify(PROFILE));
    expect(read.problems).toEqual([]);
    expect(read.profile?.funds[TECH].name).toBe("Tech Index C Acc");
  });

  it("names every field that breaks a boundary rule", () => {
    const bad = {
      ...PROFILE,
      account: { ...PROFILE.account, institutionSlug: "my-broker" },
      funds: { ...funds, GB00AAAAAAA1: { name: "Bad check digit", statementNames: ["x"] }, [BOND]: { ...funds[BOND], figi: "not a figi" } },
      closing: { ...options.closing!, cash: "1.0000000000001" }
    };
    expect(parseHargreavesProfile(JSON.stringify(bad)).problems).toEqual([
      'profile account.institutionSlug: the institution must be "hargreaves_lansdown"',
      expect.stringMatching(/^profile funds\.GB00BBBBBBB2\.figi: not a FIGI/),
      expect.stringMatching(/^profile funds\.GB00AAAAAAA1: not a valid ISIN/),
      expect.stringMatching(/^profile closing\.cash: more than 12 decimal places/)
    ]);
    expect(parseHargreavesProfile("{").problems).toEqual(["the profile is not valid JSON"]);
    expect(parseHargreavesProfile(JSON.stringify({ ...PROFILE, closing: undefined })).problems).toEqual([expect.stringContaining("profile closing:")]);
  });
});

describe("planHargreavesImport", () => {
  it("orders the files oldest first and gives each the rows it adds", () => {
    const later = file(row("04/03/2025", "04/03/2025", "INTEREST", "Interest From 10/02/2025 TO 04/03/2025", "n/a", "n/a", "0.10"));
    const { plan, problems } = planHargreavesImport({
      profileName: "profile.json",
      profileText: JSON.stringify({ ...PROFILE, closing: { ...options.closing!, cash: "0.35" } }),
      files: [
        { name: "later.csv", text: later },
        { name: "first.csv", text: FIRST }
      ]
    });
    expect(problems).toEqual([]);
    expect(plan?.accountKey).toBe("hargreaves_lansdown:isa");
    expect(plan?.files.map((entry) => [entry.name, entry.transactions.length])).toEqual([
      ["first.csv", 9],
      ["later.csv", 1]
    ]);
    expect(plan?.transactions).toHaveLength(4 + 10);
    expect(plan?.account).toEqual({ institutionSlug: "hargreaves_lansdown", durableKey: "isa", name: "Test ISA", accountType: "ISA", currency: "GBP" });
  });

  it("stops at a broken profile and reports a file's problems under its name", () => {
    expect(planHargreavesImport({ profileName: "p.json", profileText: "[]", files: [] }).plan).toBeNull();
    const { problems } = planHargreavesImport({
      profileName: "p.json",
      profileText: JSON.stringify(PROFILE),
      files: [{ name: "odd.csv", text: file(row("03/03/2025", "03/03/2025", "TRANSFER", "Something new", "n/a", "n/a", "100.00")) }]
    });
    expect(problems).toEqual(expect.arrayContaining([expect.stringMatching(/^odd\.csv: row 1 .*not one this reader knows/)]));
  });
});
