import { TransferDecisionKind } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { D } from "@/lib/decimal";
import {
  applicableLinks,
  cashRowsOf,
  findTransferPairs,
  reviewTransfers,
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
    settled: { currency, amount: value },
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
    expect(findTransferPairs([arrived, out]).toReview).toBe(1);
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
    expect(findTransferPairs(rows)).toMatchObject({ total: 5, toReview: 2 });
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

describe("findTransferPairs at scale", () => {
  /** The quadratic definition: every candidate, the greedy matching, and the counts. */
  function reference(rows: CashRow[], maxDays: number, dismissed: Array<[CashRow, CashRow]>) {
    const order = (a: CashRow, b: CashRow) => (a.date < b.date ? -1 : a.date > b.date ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const skip = new Set(dismissed.map(([o, i]) => `${o.id}>${i.id}`));
    const outs = rows.filter((r) => r.type === "WITHDRAWAL").sort(order);
    const ins = rows.filter((r) => r.type === "DEPOSIT").sort(order);
    const pairs: Array<[CashRow, CashRow]> = [];
    for (const o of outs) {
      const latest = new Date(`${o.date}T00:00:00Z`);
      latest.setUTCDate(latest.getUTCDate() + maxDays);
      for (const i of ins) {
        if (i.date < o.date || i.date > latest.toISOString().slice(0, 10)) continue;
        if (i.accountId === o.accountId || i.settled.currency !== o.settled.currency || !i.settled.amount.eq(o.settled.amount.negated()) || skip.has(`${o.id}>${i.id}`)) continue;
        pairs.push([o, i]);
      }
    }
    const taken = new Set<string>();
    const preferred = new Set<string>();
    const matched = new Set<string>();
    for (const [o, i] of pairs) {
      if (matched.has(o.id) || taken.has(i.id)) continue;
      matched.add(o.id);
      taken.add(i.id);
      preferred.add(`${o.id}>${i.id}`);
    }
    const uses = new Map<string, number>();
    for (const [o, i] of pairs) for (const id of [o.id, i.id]) uses.set(id, (uses.get(id) ?? 0) + 1);
    return pairs.map(([o, i]) => ({ label: `${o.id}>${i.id}`, preferred: preferred.has(`${o.id}>${i.id}`), alternatives: uses.get(o.id)! - 1 + uses.get(i.id)! - 1 }));
  }

  it("agrees with the quadratic definition on random ledgers, dismissals included", () => {
    let seed = 7;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    for (let round = 0; round < 40; round++) {
      const rows: CashRow[] = [];
      for (let k = 0; k < 40; k++) {
        const amount = ["100.00", "100", "250.50", "75"][random(4)];
        const date = `2025-03-${String(1 + random(12)).padStart(2, "0")}`;
        rows.push(row(["a", "b", "c"][random(3)], date, random(2) ? `-${amount}` : amount, random(5) ? "GBP" : "USD"));
      }
      const outs = rows.filter((r) => r.type === "WITHDRAWAL");
      const ins = rows.filter((r) => r.type === "DEPOSIT");
      const dismissed: Array<[CashRow, CashRow]> = outs.length && ins.length ? Array.from({ length: 6 }, () => [outs[random(outs.length)], ins[random(ins.length)]]) : [];
      const maxDays = random(5);
      const expected = reference(rows, maxDays, dismissed);
      const found = findTransferPairs(rows, { maxDays, dismissed });
      expect(found.listed.map((p) => ({ label: `${p.out.id}>${p.in.id}`, preferred: p.preferred, alternatives: p.alternatives }))).toEqual(expected);
      expect(found.total).toBe(expected.length);
      expect(found.toReview).toBe(expected.filter((p) => p.preferred).length);
      // A limit keeps the first suggestions and the whole counts; preferredOnly lists every preferred pair.
      const limited = findTransferPairs(rows, { maxDays, dismissed, limit: 3 });
      expect(limited.listed.map((p) => `${p.out.id}>${p.in.id}`)).toEqual(expected.slice(0, 3).map((p) => p.label));
      expect(limited).toMatchObject({ total: found.total, toReview: found.toReview });
      expect(findTransferPairs(rows, { maxDays, dismissed, preferredOnly: true }).listed.map((p) => `${p.out.id}>${p.in.id}`)).toEqual(expected.filter((p) => p.preferred).map((p) => p.label));
    }
  });

  it("agrees with the quadratic definition where several withdrawals compete for the same deposits, with a dismissal and both window edges", () => {
    // One amount throughout. Deposits are made first so ids do not follow dates.
    const d1 = row("b", "2025-03-03", "100.00", "GBP"); // W1's own day (the window's first day), dismissed for W1
    const d2 = row("c", "2025-03-07", "100.00", "GBP"); // the fourth day after W1 and W2 (the last day), the third after W3
    const d3 = row("a", "2025-03-08", "100.00", "GBP"); // a day too late for W1 and W2, W3's own account, the third day after W4
    const d4 = row("b", "2025-03-02", "100.00", "GBP"); // before every withdrawal
    const d5 = row("c", "2025-03-08", "100.00", "GBP"); // a day too late for W1 and W2, the fourth day after W3, W4's own account
    const w2 = row("b", "2025-03-03", "-100.00", "GBP"); // same day as W1 but a later id
    const w1 = row("a", "2025-03-03", "-100.00", "GBP");
    const w3 = row("a", "2025-03-04", "-100.00", "GBP");
    const w4 = row("c", "2025-03-05", "-100.00", "GBP");
    const rows = [d1, w3, d2, w1, d3, d4, w4, d5, w2];
    const dismissed: Array<[CashRow, CashRow]> = [[w1, d1]];
    const expected = reference(rows, 4, dismissed);
    const found = findTransferPairs(rows, { maxDays: 4, dismissed });
    const listed = found.listed.map((p) => ({ label: `${p.out.id}>${p.in.id}`, preferred: p.preferred, alternatives: p.alternatives }));
    expect(listed).toEqual(expected);
    expect(found.total).toBe(expected.length);
    expect(found.toReview).toBe(expected.filter((p) => p.preferred).length);
    // Worked by hand, so the reference itself is checked. W2 was made before W1, so on their
    // shared day W2 goes first.
    const pair = (o: CashRow, i: CashRow) => `${o.id}>${i.id}`;
    expect(w2.id < w1.id).toBe(true);
    // W2 goes first on the 3rd (smaller id) and takes D2, its only candidate (D1 is in its own
    // account); W1's other candidate D1 is dismissed, so W1 is left without a deposit. W3 then
    // takes D5 on its window's last day (D2 is taken), and W4 takes D3.
    expect(found.listed.filter((p) => p.preferred).map((p) => pair(p.out, p.in))).toEqual([pair(w2, d2), pair(w3, d5), pair(w4, d3)]);
    expect(listed.map((p) => p.label)).toEqual([pair(w2, d2), pair(w1, d2), pair(w3, d2), pair(w3, d5), pair(w4, d3)]);
    expect(found.total).toBe(5);
    // Without the dismissal W1 would take D1 on its own day.
    expect(findTransferPairs(rows, { maxDays: 4 }).listed.filter((p) => p.preferred).map((p) => pair(p.out, p.in))).toEqual([pair(w2, d2), pair(w1, d1), pair(w3, d5), pair(w4, d3)]);
    expect(reference(rows, 4, []).filter((p) => p.preferred).map((p) => p.label)).toEqual([pair(w2, d2), pair(w1, d1), pair(w3, d5), pair(w4, d3)]);
  });

  it("counts millions of candidates without building them, and keeps at most the limit", () => {
    // 3,000 equal withdrawals from one account and 3,000 equal deposits into another, one day:
    // every withdrawal is a candidate for every deposit (nine million pairs).
    const rows: CashRow[] = [];
    for (let k = 0; k < 3000; k++) rows.push(row("a", "2025-03-03", "-50.00", "GBP"), row("b", "2025-03-03", "50.00", "GBP"));
    const started = Date.now();
    const found = findTransferPairs(rows, { limit: 500 });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(found.total).toBe(9_000_000);
    expect(found.toReview).toBe(3000);
    expect(found.listed).toHaveLength(500);
    expect(found.listed[0].alternatives).toBe(2 * 2999);
    const review = reviewTransfers(rows, []);
    expect(review.suggestions).toHaveLength(500);
    expect(review).toMatchObject({ suggestionTotal: 9_000_000, toReview: 3000 });
  });
});

describe("findTransferPairs without rescans", () => {
  it("skips a withdrawal's own account's deposits together, however many share its window", () => {
    // 30,000 withdrawals from one account and 30,000 deposits into it, one day, and a single
    // deposit into another account that every withdrawal may pair with. Walking the window
    // deposit by deposit would visit the account's own deposits once per withdrawal.
    const rows: CashRow[] = [];
    for (let k = 0; k < 30_000; k++) rows.push(row("a", "2025-03-03", "-50.00", "GBP"), row("a", "2025-03-03", "50.00", "GBP"));
    const other = row("b", "2025-03-04", "50.00", "GBP");
    rows.push(other);
    const started = Date.now();
    const found = findTransferPairs(rows, { limit: 500 });
    const preferred = findTransferPairs(rows, { preferredOnly: true, limit: Number.POSITIVE_INFINITY });
    // The old window walk took about a minute here; the index takes well under a second.
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(found).toMatchObject({ total: 30_000, toReview: 1 });
    expect(found.listed).toHaveLength(500);
    expect(found.listed.every((p) => p.in.id === other.id)).toBe(true);
    expect(preferred.listed.map((p) => [p.out.id, p.in.id])).toEqual([[found.listed[0].out.id, other.id]]);
  });
});

describe("settled legs", () => {
  const T212 = { currency: "GBP", institutionSlug: "trading212" };
  const IBKR = { currency: "GBP", institutionSlug: "interactive-brokers" };
  const ledgerRow = (id: string, accountId: string, amount: string, currency: string, fxRate: string | null = null) => ({
    id,
    accountId,
    type: D(amount).lt(0) ? "WITHDRAWAL" : "DEPOSIT",
    tradeDate: new Date("2025-03-03T12:00:00.000Z"),
    currency,
    amount: D(amount),
    fxRate: fxRate === null ? null : D(fxRate),
    dedupKey: `s:${id}`
  });
  const accounts = new Map([
    ["t212", T212],
    ["ibkr", IBKR],
    ["other", IBKR]
  ]);

  it("compares the cash each row moved, as its account settles it, not the amount it states", () => {
    // A dollar withdrawal that settled in pounds at the broker's rate (640 / 1.25 = 512).
    const [out, dollars, pounds] = cashRowsOf(
      [ledgerRow("w", "t212", "-640", "USD", "1.25"), ledgerRow("d1", "ibkr", "640", "USD"), ledgerRow("d2", "other", "512", "GBP")],
      "UTC",
      accounts
    );
    expect(out.settled).toEqual({ currency: "GBP", amount: D("-512") });
    // The same stated amount moved different cash: a conversion the model cannot represent.
    expect(transferPairProblem(out, dollars)).toBe("SETTLEMENT_DIFFERS");
    expect(transferPairProblem(out, pounds)).toBeNull();
    expect(suggestTransferPairs([out, dollars, pounds]).map((p) => p.in.id)).toEqual(["d2"]);
    const link = decision(TransferDecisionKind.LINK, out, dollars);
    expect(reviewTransfers([out, dollars, pounds], [link]).links.map((l) => l.problem)).toEqual(["SETTLEMENT_DIFFERS"]);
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
    const corrected = { ...arrived, amount: D("604.00"), settled: { currency: arrived.currency, amount: D("604.00") } };
    const changed = reviewTransfers([out, corrected], [link]);
    expect(changed.links.map((l) => l.problem)).toEqual(["AMOUNTS_DIFFER"]);
    expect(applicableLinks(changed)).toEqual([]);
    // The rows of a recorded link are not suggested elsewhere until it is unlinked.
    expect(changed.suggestions).toEqual([]);
  });

  it("says a row corrected to another type is no longer a withdrawal or deposit, not that it is gone", () => {
    const out = row("a", "2025-03-03", "-640.00");
    const arrived = row("b", "2025-03-05", "640.00");
    const link = decision(TransferDecisionKind.LINK, out, arrived);
    // As the ledger loader gives them, read through cashRowsOf.
    const ledger = (rows: CashRow[]) => cashRowsOf(rows.map(({ date: _date, settled: _settled, ...rest }) => ({ ...rest, fxRate: null })), "UTC", new Map());
    expect(reviewTransfers(ledger([{ ...out, type: "FEE" }, arrived]), [link]).links.map((l) => l.problem)).toEqual(["NOT_A_WITHDRAWAL"]);
    expect(reviewTransfers(ledger([out, { ...arrived, type: "DIVIDEND" }]), [link]).links.map((l) => l.problem)).toEqual(["NOT_A_DEPOSIT"]);
    // Rows of other types are never suggested.
    expect(suggestTransferPairs(ledger([{ ...out, type: "FEE" }, arrived]), { maxDays: 4 })).toEqual([]);
  });

  it("reports a pair that holds both a link and a dismissal, and does not apply it", () => {
    const out = row("a", "2025-03-03", "-640.00");
    const arrived = row("b", "2025-03-05", "640.00");
    const link = decision(TransferDecisionKind.LINK, out, arrived);
    const dismissal = decision(TransferDecisionKind.DISMISSAL, out, arrived);
    for (const decisions of [
      [link, dismissal],
      [dismissal, link]
    ]) {
      const review = reviewTransfers([out, arrived], decisions);
      expect(review.links.map((l) => l.problem)).toEqual(["LINK_AND_DISMISSAL"]);
      expect(applicableLinks(review)).toEqual([]);
    }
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
