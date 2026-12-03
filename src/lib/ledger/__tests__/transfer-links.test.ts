import { TransferDecisionKind } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { D } from "@/lib/decimal";
import {
  applicableLinks,
  reviewTransfers,
  suggestionCount,
  suggestTransferPairs,
  transferPairProblem,
  type CashRow
} from "@/lib/ledger/transfer-links";

/** Synthetic rows only. */
let sequence = 0;
function row(accountId: string, date: string, amount: string, currency = "USD"): CashRow {
  sequence += 1;
  const value = D(amount);
  return {
    id: `tx-${String(sequence).padStart(3, "0")}`,
    accountId,
    type: value.lt(0) ? "WITHDRAWAL" : "DEPOSIT",
    date,
    tradeDate: new Date(`${date}T12:00:00.000Z`),
    currency,
    amount: value,
    dedupKey: `e:${sequence}`
  };
}

const end = (r: CashRow) => ({ accountId: r.accountId, dedupKey: r.dedupKey, tradeDate: r.tradeDate, currency: r.currency, amount: r.amount });
let decisionSequence = 0;
function decision(kind: TransferDecisionKind, out: CashRow, arrived: CashRow) {
  decisionSequence += 1;
  return { id: `d-${String(decisionSequence).padStart(3, "0")}`, kind, createdAt: new Date("2025-04-01T00:00:00.000Z"), out: end(out), in: end(arrived) };
}

const label = (p: { out: CashRow; in: CashRow; daysApart: number }) => `${p.out.id}>${p.in.id}+${p.daysApart}`;
const preferredOf = (rows: CashRow[], maxDays = 4) =>
  suggestTransferPairs(rows, { maxDays })
    .filter((p) => p.preferred)
    .map(label);
const allOf = (rows: CashRow[], maxDays = 4) => suggestTransferPairs(rows, { maxDays }).map(label);

describe("suggestTransferPairs", () => {
  it("pairs a withdrawal with a deposit of the same money in another account a few days later", () => {
    const out = row("a", "2025-03-03", "-640.00");
    const arrived = row("b", "2025-03-05", "640.00");
    const suggestions = suggestTransferPairs([arrived, out]);
    expect(suggestions.map(label)).toEqual([`${out.id}>${arrived.id}+2`]);
    expect(suggestions[0]).toMatchObject({ preferred: true, alternatives: 0 });
    expect(suggestionCount(suggestions)).toBe(1);
  });

  it("leaves out a deposit that is earlier, too late, in the same account, another currency, or another amount", () => {
    const out = row("a", "2025-03-03", "-640.00");
    expect(
      allOf([
        out,
        row("b", "2025-03-02", "640.00"),
        row("b", "2025-03-08", "640.00"),
        row("a", "2025-03-04", "640.00"),
        row("b", "2025-03-04", "640.00", "GBP"),
        row("b", "2025-03-04", "640.01")
      ])
    ).toEqual([]);
  });

  it("lists every candidate when amounts repeat, and prefers pairing them in order with each deposit used once", () => {
    const first = row("a", "2025-03-03", "-640.00");
    const second = row("a", "2025-03-04", "-640.00");
    const third = row("a", "2025-03-05", "-640.00");
    const inOne = row("b", "2025-03-04", "640.00");
    const inTwo = row("b", "2025-03-06", "640.00");
    const rows = [third, second, first, inTwo, inOne];
    expect(preferredOf(rows)).toEqual([`${first.id}>${inOne.id}+1`, `${second.id}>${inTwo.id}+2`]);
    expect(allOf(rows)).toEqual([
      `${first.id}>${inOne.id}+1`,
      `${first.id}>${inTwo.id}+3`,
      `${second.id}>${inOne.id}+0`,
      `${second.id}>${inTwo.id}+2`,
      `${third.id}>${inTwo.id}+1`
    ]);
    const suggestions = suggestTransferPairs(rows);
    expect(suggestionCount(suggestions)).toBe(2);
    // first>inOne shares `first` with first>inTwo and `inOne` with second>inOne.
    expect(suggestions[0].alternatives).toBe(2);
  });

  it("takes the same day and the last day of the window", () => {
    const out = row("a", "2025-03-03", "-15.00", "GBP");
    const sameDay = row("b", "2025-03-03", "15.00", "GBP");
    expect(allOf([out, sameDay], 0)).toEqual([`${out.id}>${sameDay.id}+0`]);
    const lastDay = row("b", "2025-03-07", "15.00", "GBP");
    expect(allOf([out, lastDay], 4)).toEqual([`${out.id}>${lastDay.id}+4`]);
    expect(allOf([out, lastDay], 3)).toEqual([]);
  });

  it("does not suggest a dismissed pair again, and either of its rows may still pair with another", () => {
    const out = row("a", "2025-03-03", "-640.00");
    const wrong = row("b", "2025-03-04", "640.00");
    const right = row("c", "2025-03-05", "640.00");
    const review = reviewTransfers([out, wrong, right], [decision(TransferDecisionKind.DISMISSAL, out, wrong)]);
    expect(review.suggestions.map(label)).toEqual([`${out.id}>${right.id}+2`]);
    expect(review.suggestions[0]).toMatchObject({ preferred: true, alternatives: 0 });
    expect(review.dismissed).toBe(1);
    expect(review.links).toEqual([]);
  });
});

describe("transferPairProblem", () => {
  const out = row("a", "2025-03-03", "-640.00");
  it("accepts a withdrawal and an equal deposit in another account", () => {
    expect(transferPairProblem(out, row("b", "2025-03-05", "640.00"))).toBeNull();
    // The dates are the user's call: a broker may date the arrival first.
    expect(transferPairProblem(out, row("b", "2025-03-01", "640.00"))).toBeNull();
  });
  it("refuses the wrong way round, one account, two currencies, and two amounts", () => {
    const arrived = row("b", "2025-03-05", "640.00");
    expect(transferPairProblem(arrived, out)).toBe("NOT_A_WITHDRAWAL");
    expect(transferPairProblem(out, out)).toBe("NOT_A_DEPOSIT");
    expect(transferPairProblem(out, row("a", "2025-03-05", "640.00"))).toBe("SAME_ACCOUNT");
    expect(transferPairProblem(out, row("b", "2025-03-05", "640.00", "GBP"))).toBe("CURRENCIES_DIFFER");
    expect(transferPairProblem(out, row("b", "2025-03-05", "639.00"))).toBe("AMOUNTS_DIFFER");
  });
});

describe("reviewTransfers", () => {
  it("applies a link whose rows are still one movement, and takes its rows out of the suggestions", () => {
    const out = row("a", "2025-03-03", "-640.00");
    const arrived = row("b", "2025-03-05", "640.00");
    const link = decision(TransferDecisionKind.LINK, out, arrived);
    const review = reviewTransfers([out, arrived], [link]);
    expect(review.links.map((l) => l.problem)).toEqual([null]);
    expect(review.suggestions).toEqual([]);
    expect(applicableLinks(review)).toEqual([{ linkId: link.id, outTransactionId: out.id, inTransactionId: arrived.id }]);
  });

  it("finds a link's rows by account and dedupe key, so a re-imported row with a new id still matches", () => {
    const out = row("a", "2025-03-03", "-640.00");
    const arrived = row("b", "2025-03-05", "640.00");
    const link = decision(TransferDecisionKind.LINK, out, arrived);
    const reimported = { ...arrived, id: "tx-reimported" };
    expect(applicableLinks(reviewTransfers([out, reimported], [link]))).toEqual([{ linkId: link.id, outTransactionId: out.id, inTransactionId: "tx-reimported" }]);
  });

  it("ignores a link whose row is gone or whose amount changed, and says why", () => {
    const out = row("a", "2025-03-03", "-640.00");
    const arrived = row("b", "2025-03-05", "640.00");
    const link = decision(TransferDecisionKind.LINK, out, arrived);
    const gone = reviewTransfers([arrived], [link]);
    expect(gone.links.map((l) => l.problem)).toEqual(["OUT_ROW_MISSING"]);
    expect(reviewTransfers([out], [link]).links.map((l) => l.problem)).toEqual(["IN_ROW_MISSING"]);
    expect(applicableLinks(gone)).toEqual([]);
    const corrected = { ...arrived, amount: D("604.00") };
    const changed = reviewTransfers([out, corrected], [link]);
    expect(changed.links.map((l) => l.problem)).toEqual(["AMOUNTS_DIFFER"]);
    expect(applicableLinks(changed)).toEqual([]);
    // The rows of a recorded link are not suggested elsewhere until it is unlinked.
    expect(changed.suggestions).toEqual([]);
  });

  it("applies only the first of two links that share a row", () => {
    const out = row("a", "2025-03-03", "-640.00");
    const one = row("b", "2025-03-05", "640.00");
    const two = row("c", "2025-03-05", "640.00");
    const first = decision(TransferDecisionKind.LINK, out, one);
    const second = decision(TransferDecisionKind.LINK, out, two);
    const review = reviewTransfers([out, one, two], [first, second]);
    expect(review.links.map((l) => l.problem)).toEqual([null, "ROW_IN_ANOTHER_LINK"]);
    expect(applicableLinks(review).map((l) => l.linkId)).toEqual([first.id]);
  });
});
