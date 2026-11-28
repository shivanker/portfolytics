// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EvidenceStrip } from "@/components/analytics/shared/EvidenceStrip";
import { evidenceSummary, issueExamples } from "@/components/analytics/shared/evidence";
import { demoTrust } from "@/lib/analytics/fixtures/demo";
import type { TrustSummary } from "@/lib/analytics/types";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn() }) }));

afterEach(() => cleanup());

const texts = (trust: TrustSummary) => evidenceSummary(trust).map((item) => item.text);

describe("valuation evidence wording", () => {
  it("summarises the demo trust: coverage carries its date; estimate share never rounds up to 100%", () => {
    const [coverage, reconciliation, ...rest] = texts(demoTrust);
    expect(coverage).toMatch(/^Prices at 20 Nov 2026 · \d{2}\.\d% market-priced$/);
    expect(coverage).not.toMatch(/100\.0%/);
    expect(reconciliation).toBe("Reconciliation matched");
    // A current valuation dated the same day adds nothing.
    expect(rest).toEqual([]);
    expect(texts({ ...demoTrust, coverage: { ...demoTrust.coverage, marketShare: 0.99996 } })[0]).toBe("Prices at 20 Nov 2026 · 99.9% market-priced");
    expect(texts({ ...demoTrust, coverage: { ...demoTrust.coverage, marketShare: 1 } })[0]).toBe("Prices at 20 Nov 2026 · 100.0% market-priced");
  });

  it("reports unpriced holdings and missing FX instead of a percentage", () => {
    expect(texts({ ...demoTrust, coverage: { ...demoTrust.coverage, unpricedCount: 2, marketShare: null, complete: false } })[0]).toBe("Prices at 20 Nov 2026 · 2 holdings without a usable price");
    expect(texts({ ...demoTrust, coverage: { ...demoTrust.coverage, missingFxCurrencies: ["USD"], marketShare: null, complete: false } })[0]).toBe("Prices at 20 Nov 2026 · Missing USD exchange rate");
  });

  it("labels a historical close's coverage with that close, and the latest valuation separately", () => {
    const historical: TrustSummary = { ...demoTrust, coverage: { ...demoTrust.coverage, asOf: "2023-12-31", unpricedCount: 1, marketShare: null, complete: false } };
    expect(texts(historical)).toEqual(["Prices at 31 Dec 2023 · 1 holding without a usable price", "Latest valuation 20 Nov 2026", "Reconciliation matched"]);
  });

  it("reports reconciliation states", () => {
    const with_ = (status: TrustSummary["reconciliation"]["status"], mismatches = 0) => texts({ ...demoTrust, reconciliation: { status, asOf: null, mismatches } })[1];
    expect(with_("MISMATCHED", 3)).toBe("3 reconciliation mismatches");
    expect(with_("MISMATCHED", 1)).toBe("1 reconciliation mismatch");
    expect(with_("STALE")).toBe("Broker evidence out of date");
    expect(with_("NONE")).toBe("No broker evidence");
  });

  it("separates the valuation state from coverage and reconciliation", () => {
    expect(texts({ ...demoTrust, valuation: { ...demoTrust.valuation, state: "UPDATING" } })[1]).toBe("Latest valuation 20 Nov 2026 · updating");
    expect(texts({ ...demoTrust, valuation: { ...demoTrust.valuation, state: "STALE" } })[1]).toBe("Latest valuation 20 Nov 2026 · out of date");
    expect(texts({ ...demoTrust, valuation: { ...demoTrust.valuation, state: "NOT_BUILT", valuationDate: null } })[1]).toBe("Valuation not built");
  });
});

describe("evidence strip", () => {
  it("is a native disclosure that expands to coverage, accounts and links", () => {
    const { container } = render(<EvidenceStrip trust={demoTrust} />);
    const details = container.querySelector("details")!;
    expect(details).not.toHaveAttribute("open");
    const summary = within(details.querySelector("summary")!);
    expect(summary.getByText("Reconciliation matched")).toBeInTheDocument();
    // The disclosure keeps a visible name at every width.
    expect(summary.getByText("Valuation evidence")).not.toHaveClass("max-sm:sr-only");
    expect(screen.getByText("Prices at 20 Nov 2026, the closing date of this view")).toBeInTheDocument();
    const operational = container.querySelector('dl[aria-label="Operational dates"]') as HTMLElement;
    expect(within(operational).getAllByRole("term").map((t) => t.textContent)).toEqual(["Latest valuation", "Broker evidence"]);
    expect(screen.getByText(/Valued from estimates/)).toBeInTheDocument();
    expect(screen.getByText("Workplace Global Equity Fund")).toBeInTheDocument();
    const table = screen.getByRole("region", { name: "Broker evidence by account" });
    expect(within(table).getAllByRole("row")).toHaveLength(demoTrust.accounts.length + 1);
    expect(within(table).getAllByText("No broker evidence").length).toBe(demoTrust.accounts.filter((a) => a.reconciliation === "NONE").length);
    expect(screen.getByRole("link", { name: /Reconciliation/ })).toHaveAttribute("href", "/reconciliation");
    expect(screen.getByRole("link", { name: /Settings/ })).toHaveAttribute("href", "/settings");
  });

  it("surfaces mismatches and unknown weights accurately", () => {
    const trust: TrustSummary = {
      ...demoTrust,
      reconciliation: { status: "MISMATCHED", asOf: "2026-11-19T10:00:00.000Z", mismatches: 2 },
      coverage: { ...demoTrust.coverage, unpricedCount: 1, complete: false, marketShare: null, unpriced: [{ instrumentId: "x", accountId: "demo-acc-t212-isa", name: "Mystery plc", symbol: "MYS", priceSource: "UNPRICED", priceDate: null, value: "0" }] },
      accounts: demoTrust.accounts.map((a, i) => (i === 0 ? { ...a, reconciliation: "MISMATCHED" as const, mismatches: 2 } : a))
    };
    render(<EvidenceStrip trust={trust} />);
    expect(screen.getByText("2 reconciliation mismatches")).toBeInTheDocument();
    expect(screen.getByText("Prices at 20 Nov 2026 · 1 holding without a usable price")).toBeInTheDocument();
    expect(screen.getByText(/1 holding has no usable price\. Their weights are unknown\./)).toBeInTheDocument();
    expect(screen.getByText("Mystery plc")).toBeInTheDocument();
    expect(screen.getByText(/^2 mismatches · /)).toBeInTheDocument();
  });
});

describe("valuation issue examples", () => {
  const issues: TrustSummary["issues"] = [
    {
      kind: "STALE_MARKET_PRICE",
      severity: "warn",
      count: 4,
      examples: [
        { instrumentId: "i1", name: "Example World ETF", date: "2025-12-27", message: "Example World ETF (EXW.L) used a market close up to 8 days old (from 27 Dec 2025 to 2 Jan 2026)." },
        { instrumentId: "i2", name: "Legacy Row plc", date: "2025-03-01", message: "The latest market price is more than 5 days old." }
      ]
    }
  ];

  it("shows the engine's message, prefixes the name and date where an older row has none, and counts the rest", () => {
    expect(issueExamples(issues[0])).toEqual([
      "Example World ETF (EXW.L) used a market close up to 8 days old (from 27 Dec 2025 to 2 Jan 2026).",
      "Legacy Row plc (1 Mar 2025): The latest market price is more than 5 days old.",
      "and 2 more"
    ]);
  });

  it("lists the messages in the expanded strip", () => {
    render(<EvidenceStrip trust={{ ...demoTrust, issues }} />);
    fireEvent.click(screen.getByText("Valuation evidence"));
    const list = screen.getByRole("list", { name: "Examples: Stale market price" });
    expect(within(list).getByText(/Example World ETF \(EXW\.L\) used a market close up to 8 days old/)).toBeInTheDocument();
    expect(within(list).getByText("and 2 more")).toBeInTheDocument();
  });
});

