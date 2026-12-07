import { describe, expect, it } from "vitest";
import { VALUATION_ISSUE_KINDS, type ValuationIssueKind } from "@/lib/analytics/types";
import { D } from "@/lib/decimal";
import { computeValuation } from "@/lib/valuation/engine";
import { issueDate, issueMoney, issueRange, type ValuationIssueRow } from "@/lib/valuation/issues";
import { buildInputs, closes, fxRows, IBKR_ACCOUNT, LDN, link, tx, XYZ } from "./builders";

const LABELS: Record<string, string> = { [XYZ.id]: "XYZ Corp (XYZ)", [LDN.id]: "London Fund (LDN)" };

/** Scenarios that, between them, raise every issue kind the engine can raise. */
function scenarios(): ValuationIssueRow[] {
  const usd = { links: new Map([[XYZ.id, link("mkt-XYZ", "USD")]]) };
  const runs = [
    // Missing ledger split: SPLIT_MISSING_IN_LEDGER, VALUE_JUMP, and an oversell (NEGATIVE_QUANTITY).
    buildInputs({
      transactions: [
        tx({ date: "2024-01-02", type: "DEPOSIT", amount: "10000" }),
        tx({ date: "2024-01-02", type: "BUY", instrument: XYZ, currency: "USD", quantity: "10", price: "100", amount: "-1000", fxRate: "1.25" }),
        tx({ date: "2024-01-08", type: "SELL", instrument: XYZ, currency: "USD", quantity: "-20", price: "60", amount: "1200", fxRate: "1.20" })
      ],
      valuationDate: "2024-01-10",
      ...usd,
      prices: new Map([["mkt-XYZ", closes({ "2024-01-02": "100", "2024-01-03": "110", "2024-01-04": "56", "2024-01-08": "60" })]]),
      providerSplits: new Map([["mkt-XYZ", [{ exDate: "2024-01-04", ratio: D(2) }]]]),
      fxRows: fxRows({ "2024-01-02": { GBP: "1", USD: "1.25" }, "2024-01-09": { GBP: "1", USD: "1.20" } })
    }),
    // A ledger split the market data does not show.
    buildInputs({
      transactions: [
        tx({ date: "2024-01-02", type: "DEPOSIT", amount: "10000" }),
        tx({ date: "2024-01-02", type: "BUY", instrument: XYZ, currency: "USD", quantity: "10", price: "100", amount: "-1000", fxRate: "1.25" }),
        tx({ at: "2024-01-04T08:00:00.000Z", type: "SPLIT", instrument: XYZ, currency: "USD", quantity: "10", amount: "0" })
      ],
      valuationDate: "2024-01-05",
      ...usd,
      prices: new Map([["mkt-XYZ", closes({ "2024-01-02": "100", "2024-01-04": "50", "2024-01-05": "50" })]]),
      fxRows: fxRows({ "2024-01-02": { GBP: "1", USD: "1.25" } })
    }),
    // In-kind transfer, unknown rows, and no price at all (UNPRICED_POSITION, UNRESOLVED_SYMBOL).
    buildInputs({
      transactions: [
        tx({ date: "2024-03-01", type: "TRANSFER_IN", instrument: LDN, currency: "GBX", quantity: "100", amount: "0" }),
        tx({ date: "2024-03-02", type: "UNKNOWN", amount: "5" })
      ],
      valuationDate: "2024-03-03"
    }),
    // Trade-price carry beyond 30 days (UNPRICED_POSITION, warn).
    buildInputs({
      transactions: [
        tx({ date: "2024-04-01", type: "DEPOSIT", amount: "2000" }),
        tx({ date: "2024-04-01", type: "BUY", instrument: LDN, currency: "GBX", quantity: "10", price: "100", amount: "-1000" })
      ],
      valuationDate: "2024-05-10"
    }),
    // FX gap: FX_MISSING and an UNPRICED_POSITION for the missing rate.
    buildInputs({
      transactions: [
        tx({ account: IBKR_ACCOUNT, accountId: "acct-ibkr", date: "2024-04-01", type: "DEPOSIT", amount: "1000" }),
        tx({ account: IBKR_ACCOUNT, accountId: "acct-ibkr", date: "2024-04-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "1", price: "100", amount: "-100", fxRate: "1.25" })
      ],
      valuationDate: "2024-04-01",
      ...usd,
      prices: new Map([["mkt-XYZ", closes({ "2024-04-01": "100" })]])
    }),
    // Stale close and stale FX.
    buildInputs({
      transactions: [
        tx({ date: "2024-04-01", type: "DEPOSIT", amount: "1000" }),
        tx({ date: "2024-04-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "1", price: "100", amount: "-100", fxRate: "1.25" })
      ],
      valuationDate: "2024-04-12",
      ...usd,
      prices: new Map([["mkt-XYZ", closes({ "2024-04-01": "100" })]]),
      fxRows: fxRows({ "2024-04-01": { GBP: "1", USD: "1.25" } })
    }),
    // A listing that failed the price check.
    buildInputs({
      transactions: [
        tx({ date: "2024-04-01", type: "DEPOSIT", amount: "1000" }),
        tx({ date: "2024-04-01", type: "BUY", instrument: LDN, currency: "GBX", quantity: "10", price: "100", amount: "-1000" })
      ],
      valuationDate: "2024-04-02",
      links: new Map([[LDN.id, link("mkt-LDN", "GBX", "PRICE_CHECK_FAILED")]])
    }),
    // Live data on the valuation date too far from the last close and daily rate (LIVE_DATA_SET_ASIDE, twice).
    buildInputs({
      transactions: [
        tx({ date: "2024-04-01", type: "DEPOSIT", amount: "1000" }),
        tx({ date: "2024-04-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "1", price: "100", amount: "-100", fxRate: "1.25" })
      ],
      valuationDate: "2024-04-02",
      ...usd,
      prices: new Map([["mkt-XYZ", closes({ "2024-04-01": "100" })]]),
      fxRows: fxRows({ "2024-04-01": { GBP: "1", USD: "1.25" } }),
      quotes: new Map([
        [
          "mkt-XYZ",
          { marketSymbolId: "mkt-XYZ", price: D("200"), currencyRaw: "USD", quotedAt: new Date("2024-04-02T15:00:00Z"), sessionDate: "2024-04-02", sessionEnd: new Date("2024-04-02T20:00:00Z"), delayed: false }
        ]
      ]),
      liveRates: new Map([["USD", { quote: "USD", rate: D("1.5"), quotedAt: new Date("2024-04-02T15:00:00Z"), sessionEnd: new Date("2024-04-02T23:00:00Z") }]])
    }),
    // A listing this user's trades could not check (PRICE_NOT_CHECKED).
    buildInputs({
      transactions: [
        tx({ date: "2024-04-01", type: "DEPOSIT", amount: "1000" }),
        tx({ date: "2024-04-01", type: "BUY", instrument: XYZ, currency: "USD", quantity: "1", amount: "-100", fxRate: "1.25" })
      ],
      valuationDate: "2024-04-02",
      links: new Map([[XYZ.id, { ...link("mkt-XYZ", "USD"), userPriceCheck: "NOT_CHECKED" as const }]]),
      prices: new Map([["mkt-XYZ", closes({ "2024-04-01": "100", "2024-04-02": "101" })]]),
      fxRows: fxRows({ "2024-04-01": { GBP: "1", USD: "1.25" } })
    })
  ];
  return runs.flatMap((inputs) => computeValuation(inputs).issues);
}

describe("valuation issue messages", () => {
  const issues = scenarios();

  it("raises a set-aside live quote and a set-aside live rate, each once", () => {
    const live = issues.filter((i) => i.kind === "LIVE_DATA_SET_ASIDE");
    expect(live.map((i) => [i.instrumentId, i.detail.reason, i.detail.currency ?? null, i.severity])).toEqual([
      [XYZ.id, "QUOTE_OUT_OF_BAND", null, "info"],
      [null, "RATE_OUT_OF_BAND", "USD", "info"]
    ]);
  });

  it("covers every issue kind the engine raises", () => {
    const raised = new Set(issues.map((i) => i.kind));
    // SHADOW_CLAMPED belongs to the analytics benchmark comparison, not the engine.
    const engineKinds = VALUATION_ISSUE_KINDS.filter((k: ValuationIssueKind) => k !== "SHADOW_CLAMPED");
    expect([...raised].sort()).toEqual([...engineKinds].sort());
  });

  it("gives each a short plain-English message naming the instrument and date", () => {
    for (const issue of issues) {
      const message = issue.detail.message;
      const where = `${issue.kind}: ${message}`;
      expect(message.length, where).toBeGreaterThan(20);
      expect(message.length, where).toBeLessThanOrEqual(200);
      expect(message, where).not.toMatch(/\d{4}-\d{2}-\d{2}/); // no ISO dates
      expect(message, where).not.toMatch(/\b[A-Z]{2,}_[A-Z_]+\b/); // no enum codes
      expect(message, where).not.toMatch(/scripts\//);
      expect(message, where).toMatch(/[.)]$/);
      if (issue.instrumentId) expect(message, where).toContain(LABELS[issue.instrumentId]);
      if (issue.date && issue.kind !== "FX_MISSING" && issue.kind !== "FX_STALE") expect(message, where).toContain(issueDate(issue.date));
    }
  });

  it("formats dates, ranges and money as the pages do", () => {
    expect(issueDate("2025-09-03")).toBe("3 Sept 2025");
    expect(issueRange("2025-12-27", "2025-12-27")).toBe("on 27 Dec 2025");
    expect(issueRange("2025-12-27", "2026-01-02")).toBe("from 27 Dec 2025 to 2 Jan 2026");
    expect(issueMoney("GBP", D("-1234.5"))).toBe("£1,234.50");
  });
});
