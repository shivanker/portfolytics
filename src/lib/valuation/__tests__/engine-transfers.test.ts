import { describe, expect, it } from "vitest";
import { checkDailyIdentity } from "@/lib/valuation/checks";
import { computeValuation, type ValuationResult } from "@/lib/valuation/engine";
import type { ValuationInputs } from "@/lib/valuation/inputs";
import { D } from "@/lib/decimal";
import { transferLegsDigest } from "@/lib/valuation/transfer-legs";
import { buildInputs, fxRows, IBKR_ACCOUNT, plain, tx } from "./builders";

// EUR→GBP fixed at 1, so the USD figure is USD per GBP: 1.25 while the money leaves, 1.40 when it lands.
const FX = fxRows({
  "2025-03-03": { GBP: "1", USD: "1.25" },
  "2025-03-04": { GBP: "1", USD: "1.25" },
  "2025-03-05": { GBP: "1", USD: "1.25" },
  "2025-03-06": { GBP: "1", USD: "1.40" }
});

const ledger = () => [
  tx({ id: "paid-in", date: "2025-03-03", type: "DEPOSIT", currency: "USD", amount: "1500", account: IBKR_ACCOUNT, accountId: "acct-from" }),
  tx({ id: "sent", date: "2025-03-04", type: "WITHDRAWAL", currency: "USD", amount: "-700", account: IBKR_ACCOUNT, accountId: "acct-from" }),
  tx({ id: "arrived", date: "2025-03-06", type: "DEPOSIT", currency: "USD", amount: "700", account: IBKR_ACCOUNT, accountId: "acct-to" })
];

/** The digest of two legs: account, own ledger day, and the cash each settled (signed). */
const legs = (out: [string, string, string, string], arrived: [string, string, string, string]) =>
  transferLegsDigest(
    { accountId: out[0], date: out[1], settled: { currency: out[2], amount: D(out[3]) } },
    { accountId: arrived[0], date: arrived[1], settled: { currency: arrived[2], amount: D(arrived[3]) } }
  );

const transferRows = (result: ValuationResult) => result.transfers.map((t) => ({ ...plain(t), ...(t.transit ? { transit: t.transit.map((v) => v.toFixed()) } : {}) }));
const stripped = (result: ValuationResult) => ({ portfolioDays: result.portfolioDays.map(plain), positionDays: result.positionDays.map(plain) });

function accountDay(result: ValuationResult, accountId: string, date: string) {
  const row = result.portfolioDays.find((d) => d.accountId === accountId && d.date === date);
  if (!row) throw new Error(`no day ${date} for ${accountId}`);
  return plain(row);
}

describe("computeValuation: transfers between the user's own accounts", () => {
  it("reports each linked pair with the day and base-currency value of each leg, and changes no account's figures", () => {
    const without = computeValuation(buildInputs({ transactions: ledger(), valuationDate: "2025-03-06", fxRows: FX }));
    const linked = computeValuation(
      buildInputs({
        transactions: ledger(),
        valuationDate: "2025-03-06",
        fxRows: FX,
        transferLinks: [{ linkId: "link-1", outTransactionId: "sent", inTransactionId: "arrived" }]
      })
    );
    expect(transferRows(linked)).toEqual([
      // USD 700 at 1.25 when it left, at 1.40 when it landed.
      // In transit on the 4th and 5th, valued at those days' rate.
      {
        linkId: "link-1",
        outAccountId: "acct-from",
        outDate: "2025-03-04",
        outValue: "560",
        inAccountId: "acct-to",
        inDate: "2025-03-06",
        inValue: "500",
        currency: "USD",
        amount: "700",
        legs: legs(["acct-from", "2025-03-04", "USD", "-700"], ["acct-to", "2025-03-06", "USD", "700"]),
        transit: ["560", "560"]
      }
    ]);
    expect(linked.stats.transferLinks).toEqual({ recorded: 1, applied: 1 });
    expect(stripped(linked)).toEqual(stripped(without));
    expect(without.transfers).toEqual([]);
    expect(without.stats.transferLinks).toBeUndefined();
    expect(accountDay(linked, "acct-from", "2025-03-04")).toMatchObject({ withdrawals: "560" });
    expect(checkDailyIdentity(linked)).toEqual([]);
  });

  it("records the legs when the broker dates the arrival before the departure", () => {
    const transactions = [
      tx({ id: "paid-in", date: "2025-03-03", type: "DEPOSIT", currency: "USD", amount: "1500", account: IBKR_ACCOUNT, accountId: "acct-from" }),
      tx({ id: "arrived", date: "2025-03-04", type: "DEPOSIT", currency: "USD", amount: "700", account: IBKR_ACCOUNT, accountId: "acct-to" }),
      tx({ id: "sent", date: "2025-03-06", type: "WITHDRAWAL", currency: "USD", amount: "-700", account: IBKR_ACCOUNT, accountId: "acct-from" })
    ];
    const linked = computeValuation(
      buildInputs({ transactions, valuationDate: "2025-03-06", fxRows: FX, transferLinks: [{ linkId: "link-1", outTransactionId: "sent", inTransactionId: "arrived" }] })
    );
    expect(transferRows(linked)).toEqual([
      {
        linkId: "link-1",
        outAccountId: "acct-from",
        outDate: "2025-03-06",
        outValue: "500",
        inAccountId: "acct-to",
        inDate: "2025-03-04",
        inValue: "560",
        currency: "USD",
        amount: "700",
        legs: legs(["acct-from", "2025-03-06", "USD", "-700"], ["acct-to", "2025-03-04", "USD", "700"]),
        transit: ["560", "560"]
      }
    ]);
  });

  it("digests a leg dated after the valuation day by its own day, though it is applied on the valuation day", () => {
    const transactions = [
      tx({ id: "paid-in", date: "2025-03-03", type: "DEPOSIT", currency: "USD", amount: "1500", account: IBKR_ACCOUNT, accountId: "acct-from" }),
      tx({ id: "sent", date: "2025-03-05", type: "WITHDRAWAL", currency: "USD", amount: "-700", account: IBKR_ACCOUNT, accountId: "acct-from" }),
      tx({ id: "arrived", date: "2025-03-09", type: "DEPOSIT", currency: "USD", amount: "700", account: IBKR_ACCOUNT, accountId: "acct-to" })
    ];
    const linked = computeValuation(
      buildInputs({ transactions, valuationDate: "2025-03-06", fxRows: FX, transferLinks: [{ linkId: "link-1", outTransactionId: "sent", inTransactionId: "arrived" }] })
    );
    expect(linked.transfers).toHaveLength(1);
    expect(linked.transfers[0].inDate).toBe("2025-03-06");
    expect(linked.transfers[0].legs).toBe(legs(["acct-from", "2025-03-05", "USD", "-700"], ["acct-to", "2025-03-09", "USD", "700"]));
  });

  it("values the money in transit at each day's rate, as an account holding it is valued, in both directions", () => {
    // The dollar moves on the 5th, a day between the two legs.
    const moving = fxRows({
      "2025-03-03": { GBP: "1", USD: "1.25" },
      "2025-03-04": { GBP: "1", USD: "1.25" },
      "2025-03-05": { GBP: "1", USD: "1.30" },
      "2025-03-06": { GBP: "1", USD: "1.40" }
    });
    const run = (sentOn: string, arrivedOn: string) =>
      computeValuation(
        buildInputs({
          transactions: [
            tx({ id: "paid-in", date: "2025-03-03", type: "DEPOSIT", currency: "USD", amount: "1500", account: IBKR_ACCOUNT, accountId: "acct-from" }),
            tx({ id: "sent", date: sentOn, type: "WITHDRAWAL", currency: "USD", amount: "-700", account: IBKR_ACCOUNT, accountId: "acct-from" }),
            tx({ id: "arrived", date: arrivedOn, type: "DEPOSIT", currency: "USD", amount: "700", account: IBKR_ACCOUNT, accountId: "acct-to" })
          ].sort((a, b) => (a.tradeDate < b.tradeDate ? -1 : 1)),
          valuationDate: "2025-03-06",
          fxRows: moving,
          transferLinks: [{ linkId: "link-1", outTransactionId: "sent", inTransactionId: "arrived" }]
        })
      );
    const forward = run("2025-03-04", "2025-03-06");
    const backward = run("2025-03-06", "2025-03-04");
    const transit = (result: ValuationResult) => result.transfers[0].transit!.map((v) => v.toFixed(6));
    expect(transit(forward)).toEqual(["560.000000", "538.461538"]);
    expect(transit(backward)).toEqual(transit(forward));
    // The receiving account holds exactly the money from the 4th when the arrival is dated first:
    // its cash on each day in transit is the transit value.
    expect(["2025-03-04", "2025-03-05"].map((date) => accountDay(backward, "acct-to", date).cashValue)).toEqual(backward.transfers[0].transit!.map((v) => v.toFixed()));
    expect(checkDailyIdentity(forward)).toEqual([]);
    // Base-currency money needs none: its value does not move.
    const pounds = computeValuation(
      buildInputs({
        transactions: [
          tx({ id: "paid-in", date: "2025-03-03", type: "DEPOSIT", currency: "GBP", amount: "1500", accountId: "acct-from" }),
          tx({ id: "sent", date: "2025-03-04", type: "WITHDRAWAL", currency: "GBP", amount: "-700", accountId: "acct-from" }),
          tx({ id: "arrived", date: "2025-03-06", type: "DEPOSIT", currency: "GBP", amount: "700", accountId: "acct-to" })
        ],
        valuationDate: "2025-03-06",
        fxRows: moving,
        transferLinks: [{ linkId: "link-1", outTransactionId: "sent", inTransactionId: "arrived" }]
      })
    );
    expect(pounds.transfers[0].transit).toBeUndefined();
  });

  it("ignores a link whose rows are the wrong way round, in one account, or named twice", () => {
    const run = (transferLinks: NonNullable<ValuationInputs["transferLinks"]>, recorded?: number) =>
      computeValuation(buildInputs({ transactions: ledger(), valuationDate: "2025-03-06", fxRows: FX, transferLinks, transferLinksRecorded: recorded }));
    expect(run([{ linkId: "l", outTransactionId: "arrived", inTransactionId: "sent" }]).transfers).toEqual([]);
    expect(run([{ linkId: "l", outTransactionId: "sent", inTransactionId: "paid-in" }]).transfers).toEqual([]);
    expect(run([{ linkId: "l", outTransactionId: "sent", inTransactionId: "sent" }]).transfers).toEqual([]);
    const twice = run([
      { linkId: "l1", outTransactionId: "sent", inTransactionId: "arrived" },
      { linkId: "l2", outTransactionId: "sent", inTransactionId: "arrived" }
    ]);
    expect(twice.transfers.map((t) => t.linkId)).toEqual(["l1"]);
    expect(twice.stats.transferLinks).toEqual({ recorded: 2, applied: 1 });
    // A link whose ledger row is gone never reaches the engine; the stats still count it.
    expect(run([], 2).stats.transferLinks).toEqual({ recorded: 2, applied: 0 });
  });
});
