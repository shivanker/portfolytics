import { describe, expect, it } from "vitest";
import { checkDailyIdentity } from "@/lib/valuation/checks";
import { computeValuation, type ValuationResult } from "@/lib/valuation/engine";
import type { ValuationInputs } from "@/lib/valuation/inputs";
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
    expect(linked.transfers.map(plain)).toEqual([
      // USD 700 at 1.25 when it left, at 1.40 when it landed.
      { linkId: "link-1", outAccountId: "acct-from", outDate: "2025-03-04", outValue: "560", inAccountId: "acct-to", inDate: "2025-03-06", inValue: "500" }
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
    expect(linked.transfers.map(plain)).toEqual([
      { linkId: "link-1", outAccountId: "acct-from", outDate: "2025-03-06", outValue: "500", inAccountId: "acct-to", inDate: "2025-03-04", inValue: "560" }
    ]);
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
