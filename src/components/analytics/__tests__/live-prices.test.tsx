// @vitest-environment jsdom
/**
 * Live prices in the interface (WP31): the evidence strip's texts and expanded lists, the "Live"
 * tag, the chart's provisional point, and the live rows of Overview, Holdings, holding detail, and
 * Performance, from the demo fixtures' live variants. Synthetic values only.
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EvidenceStrip } from "@/components/analytics/shared/EvidenceStrip";
import { evidenceSummary, liveQuotePositions, priceHeading } from "@/components/analytics/shared/evidence";
import { LiveTag } from "@/components/analytics/shared/LiveTag";
import { PageFactsProvider } from "@/components/analytics/shared/PageFacts";
import { TimeSeriesChart } from "@/components/analytics/shared/TimeSeriesChart";
import {
  benchmarkLiveOfView,
  benchmarkProvisionalLabel,
  exchangeRatesLine,
  formatLiveRate,
  liveOfView,
  liveState,
  liveTagTitle,
  provisionalLabel,
  quoteShortText,
  quoteText,
  rateText
} from "@/components/analytics/shared/live";
import { OverviewView } from "@/components/analytics/overview/OverviewView";
import { HoldingsView } from "@/components/analytics/holdings/HoldingsView";
import { HoldingDetailView } from "@/components/analytics/holdings/HoldingDetailView";
import { PerformanceView } from "@/components/analytics/performance/PerformanceView";
import { livePriceTitle } from "@/components/analytics/holdings/labels";
import { detailLive, lastPriceLiveText, pricePointSourceText } from "@/components/analytics/holdings/detail";
import {
  DEMO_LIVE_TIME_ZONE,
  DEMO_VALUATION_DATE,
  demoFilters,
  demoLiveHoldingDetail,
  demoLiveHoldingsFor,
  demoLiveMark,
  demoLiveOverview,
  demoLivePerformance,
  demoLiveQuery,
  demoLiveTrust,
  demoBenchmarkLiveMark,
  demoOverview,
  demoPerformance,
  demoQuery,
  demoTrust,
  withBenchmarkLive,
  withDuelLive,
  type DemoLiveState
} from "@/lib/analytics/fixtures/demo";
import type { LiveMark, LiveQuoteMark, LiveRateMark, TrustSummary } from "@/lib/analytics/types";

const nav = vi.hoisted(() => ({ params: new URLSearchParams() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => nav.params
}));
// Charts render only at a measured width.
vi.mock("@/components/analytics/shared/useElementWidth", () => ({ useElementWidth: () => ({ ref: { current: null }, width: 640 }) }));

afterEach(() => {
  cleanup();
  nav.params = new URLSearchParams();
});

/** The fixture's coverage with a 99.5% market-priced share, as the plan's examples read. */
const at995 = (trust: TrustSummary): TrustSummary => ({ ...trust, coverage: { ...trust.coverage, marketShare: 0.995, unpricedCount: 0, missingFxCurrencies: [] } });
const coverageText = (trust: TrustSummary, updating = false) => evidenceSummary(at995(trust), { updating })[0].text;
const names = Object.fromEntries(demoFilters.accounts.map((a) => [a.id, a.name]));
const withFacts = (node: ReactNode, timeZone: string | null = DEMO_LIVE_TIME_ZONE) => (
  <PageFactsProvider marketData={false} timeZone={timeZone}>
    {node}
  </PageFactsProvider>
);

const quote = (overrides: Partial<LiveQuoteMark> = {}): LiveQuoteMark => ({
  quotedAt: "2026-12-05T15:42:00.000Z",
  localDate: "2026-12-05",
  localTime: "15:42",
  sessionOpen: true,
  delayed: false,
  ...overrides
});
const usd: LiveRateMark = { currency: "USD", rate: "1.30071", quotedAt: "2026-12-05T08:10:00.000Z", localTime: "08:10" };
const chf: LiveRateMark = { currency: "CHF", rate: "1.1081", quotedAt: "2026-12-05T08:10:05.000Z", localTime: "08:10" };

describe("the strip's coverage item", () => {
  it("reads as the plan's five states", () => {
    expect(coverageText(demoTrust)).toBe("Prices at 20 Nov 2026 · 99.5% market-priced");
    expect(coverageText(demoLiveTrust("live"))).toBe("Prices at 20 Nov 2026, 15:42 · live · 99.5% market-priced");
    expect(coverageText(demoLiveTrust("delayed"))).toBe("Prices at 20 Nov 2026, 15:42 · live, some delayed · 99.5% market-priced");
    expect(coverageText(demoLiveTrust("afterClose"))).toBe("Prices at 20 Nov 2026, 16:35 · 99.5% market-priced");
    expect(coverageText(demoLiveTrust("ratesOnly"))).toBe("Prices at 20 Nov 2026 · live exchange rates · 99.5% market-priced");
  });

  it("takes the date and time from the newest quote, never from a rate, and adds nothing for rates beside quotes", () => {
    const trust: TrustSummary = { ...demoTrust, coverage: { ...demoTrust.coverage, asOf: "2026-12-05", live: { quote: quote(), rates: [{ ...usd, localTime: "15:59" }], positions: [] } } };
    expect(coverageText(trust)).toBe("Prices at 5 Dec 2026, 15:42 · live · 99.5% market-priced");
  });

  it("keeps 'updating', the unpriced and the missing-rate wording after the same prefix", () => {
    const live = at995(demoLiveTrust("live"));
    expect(coverageText(demoLiveTrust("live"), true)).toBe("Prices at 20 Nov 2026, 15:42 · live · updating · 99.5% market-priced");
    const unpriced: TrustSummary = { ...live, coverage: { ...live.coverage, unpricedCount: 2 } };
    expect(evidenceSummary(unpriced)[0]).toMatchObject({ text: "Prices at 20 Nov 2026, 15:42 · live · 2 holdings without a usable price", tone: "loss" });
    const noFx: TrustSummary = { ...live, coverage: { ...live.coverage, missingFxCurrencies: ["CHF"] } };
    expect(evidenceSummary(noFx)[0].text).toBe("Prices at 20 Nov 2026, 15:42 · live · Missing CHF exchange rate");
  });

  it("keeps the tone it had: partly estimated is a warning, live or not", () => {
    expect(evidenceSummary(at995(demoLiveTrust("live")))[0].tone).toBe("warn");
    const full = { ...demoLiveTrust("live"), coverage: { ...demoLiveTrust("live").coverage, marketShare: 1 } };
    expect(evidenceSummary(full)[0].tone).toBe("neutral");
  });
});

describe("the expanded strip with live prices", () => {
  it("heads the prices with the quote time and the zone, lists the live positions, the live rates, and how live figures settle", () => {
    const trust = demoLiveTrust("live");
    const count = liveQuotePositions(trust).length;
    expect(count).toBeGreaterThanOrEqual(3);
    render(withFacts(<EvidenceStrip trust={trust} />));
    expect(
      screen.getByText(`Prices at 20 Nov 2026, 15:42: live quotes for ${count} holdings, closing prices for the rest (times in Europe/London)`)
    ).toBeInTheDocument();
    const list = screen.getByRole("list", { name: "Priced from live quotes" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(count);
    expect(items[0]).toHaveTextContent(/Live quote · 15:42 · £/);
    expect(screen.getByText("Exchange rates: live for USD (0.7893 at 15:41); the European Central Bank's daily rate for the rest.")).toBeInTheDocument();
    expect(screen.getByText(/^Today's figures move with live quotes and exchange rates until you next refresh/)).toBeInTheDocument();
    expect(screen.getByText(/valued from market prices \(closing prices and live quotes\) and available exchange rates/)).toBeInTheDocument();
  });

  it("marks delayed quotes, says 'latest' after the close, and leaves the zone out when it is not known", () => {
    const { unmount } = render(withFacts(<EvidenceStrip trust={demoLiveTrust("delayed")} />));
    expect(screen.getAllByText(/Live quote · 15:27 · delayed/).length).toBeGreaterThan(0);
    unmount();
    render(withFacts(<EvidenceStrip trust={demoLiveTrust("afterClose")} />, null));
    expect(screen.getByText(/^Prices at 20 Nov 2026, 16:35: latest quotes for \d+ holdings, closing prices for the rest$/)).toBeInTheDocument();
    expect(screen.getAllByText(/Latest quote · 16:35/).length).toBeGreaterThan(0);
  });

  it("with live rates only keeps the closing-date heading and names the rates", () => {
    const trust = demoLiveTrust("ratesOnly");
    expect(priceHeading(trust, DEMO_LIVE_TIME_ZONE)).toBe("Prices at 20 Nov 2026, the closing date of this view");
    render(withFacts(<EvidenceStrip trust={trust} />));
    expect(screen.queryByRole("list", { name: "Priced from live quotes" })).not.toBeInTheDocument();
    expect(screen.getByText(/^Exchange rates: live for USD/)).toBeInTheDocument();
    expect(screen.getByText(/valued from market prices and available exchange rates/)).toBeInTheDocument();
  });

  it("adds nothing live when nothing is live", () => {
    render(withFacts(<EvidenceStrip trust={demoTrust} />));
    expect(screen.getByText("Prices at 20 Nov 2026, the closing date of this view")).toBeInTheDocument();
    expect(screen.queryByText(/Exchange rates: live/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Today's figures move/)).not.toBeInTheDocument();
  });

  it("lists two rates in the plan's words", () => {
    expect(exchangeRatesLine([usd, chf])).toBe("Exchange rates: live for USD (1.3007 at 08:10) and CHF (1.1081 at 08:10); the European Central Bank's daily rate for the rest.");
    expect(exchangeRatesLine([])).toBeNull();
  });
});

describe("live wording", () => {
  it("names a quote by its session and delay", () => {
    expect(quoteShortText(quote())).toBe("Live · 15:42");
    expect(quoteShortText(quote({ sessionOpen: false, localTime: "16:35" }))).toBe("Latest · 16:35");
    expect(quoteText(quote({ delayed: true }))).toBe("Live quote · 15:42 · delayed");
    expect(quoteText(quote({ sessionOpen: false, localTime: "16:35" }))).toBe("Latest quote · 16:35");
  });

  it("formats rates for display only", () => {
    expect(formatLiveRate("1.30071234")).toBe("1.3007");
    expect(formatLiveRate("0.78931")).toBe("0.78931");
    expect(formatLiveRate("0.7893")).toBe("0.7893");
    expect(formatLiveRate("0.0052134567")).toBe("0.0052135");
    expect(formatLiveRate("152.3")).toBe("152.3000");
    expect(rateText(usd)).toBe("USD at live rate 1.3007 (08:10)");
    expect(rateText(usd, { withValue: false })).toBe("USD at live rate 08:10");
  });

  it("tells the scope's state from its mark", () => {
    expect(liveState(null)).toBe("none");
    expect(liveState({ quote: null, rates: [] })).toBe("none");
    expect(liveState({ quote: quote(), rates: [] })).toBe("live");
    expect(liveState({ quote: quote({ delayed: true }), rates: [] })).toBe("delayed");
    expect(liveState({ quote: quote({ sessionOpen: false }), rates: [usd] })).toBe("closed");
    expect(liveState({ quote: null, rates: [usd] })).toBe("rates");
  });

  it("uses a view's live mark only when the view ends on the valuation date", () => {
    const query = demoLiveQuery("live");
    expect(liveOfView(query)).toEqual(query.live);
    expect(liveOfView({ ...query, period: { ...query.period, end: "2026-10-31" } })).toBeNull();
    expect(liveOfView(demoQuery)).toBeNull();
    expect(liveOfView({ ...query, run: null })).toBeNull();
  });

  it("labels the provisional point and the tag", () => {
    const live: LiveMark = { quote: quote(), rates: [usd] };
    expect(provisionalLabel(live)).toBe("Live quotes at 15:42; this point moves until the close.");
    expect(provisionalLabel({ quote: null, rates: [usd] })).toBe("Live exchange rates; this point can move until tomorrow.");
    expect(provisionalLabel({ quote: quote({ sessionOpen: false, localTime: "16:35" }), rates: [] })).toBe("Latest quotes at 16:35; this point moves until the close is stored.");
    expect(liveTagTitle(live)).toBe("Includes live quotes at 15:42.");
    expect(liveTagTitle({ quote: null, rates: [usd, { ...chf, quotedAt: "2026-12-05T08:12:00.000Z", localTime: "08:12" }] })).toBe("Includes live exchange rates at 08:12.");
  });
});

describe("LiveTag", () => {
  it("says 'Live' with a title naming the time, which screen readers hear too", () => {
    render(<LiveTag live={{ quote: quote(), rates: [] }} />);
    const tag = screen.getByTitle("Includes live quotes at 15:42.");
    expect(tag).toHaveTextContent("Live. Includes live quotes at 15:42.");
    expect(tag).toHaveClass("text-meta");
  });

  it("renders nothing without live inputs", () => {
    const { container } = render(
      <>
        <LiveTag live={null} />
        <LiveTag live={{ quote: null, rates: [] }} />
      </>
    );
    expect(container).toBeEmptyDOMElement();
  });
});

describe("the chart's provisional point", () => {
  const data = [
    { date: "2026-11-18", value: 100 },
    { date: "2026-11-19", value: 102 },
    { date: DEMO_VALUATION_DATE, value: 103 }
  ];
  const series = [{ key: "value", label: "Portfolio value", color: "mint" as const }];

  it("draws today's point as a hollow ring and adds its line to the readout", () => {
    const { container } = render(
      <TimeSeriesChart label="Growth" data={data} series={series} provisional={{ date: DEMO_VALUATION_DATE, label: "Live quotes at 15:42; this point moves until the close." }} />
    );
    const ring = container.querySelector("circle[data-provisional]");
    expect(ring).not.toBeNull();
    expect(ring).toHaveAttribute("fill", "var(--panel)");
    const chart = screen.getByRole("group", { name: /^Growth\./ });
    fireEvent.keyDown(chart, { key: "End" });
    expect(screen.getAllByText("Live quotes at 15:42; this point moves until the close.").length).toBeGreaterThan(0);
    expect(container.querySelector("[aria-live='polite']:not(:empty)")?.textContent).toMatch(/Live quotes at 15:42; this point moves until the close\.$/);
    fireEvent.keyDown(chart, { key: "Home" });
    expect(screen.queryByText("Live quotes at 15:42; this point moves until the close.")).not.toBeInTheDocument();
  });

  it("keeps the filled end dot without a provisional point, or when it names another date", () => {
    const { container, rerender } = render(<TimeSeriesChart label="Growth" data={data} series={series} />);
    expect(container.querySelector("circle[data-provisional]")).toBeNull();
    rerender(<TimeSeriesChart label="Growth" data={data} series={series} provisional={{ date: "2026-11-21", label: "x" }} />);
    expect(container.querySelector("circle[data-provisional]")).toBeNull();
  });
});

describe("a chart with a provisional point per series group (WP31)", () => {
  const data = [
    { date: "2026-11-19", actual: 100, shadow: 98 },
    { date: DEMO_VALUATION_DATE, actual: 103, shadow: 99 }
  ];
  const series = [
    { key: "actual", label: "Portfolio", color: "mint" as const },
    { key: "shadow", label: "Shadow", color: "pine-benchmark" as const, style: "dashed" as const }
  ];
  const benchmarkLine = "Synthetic index shadow: live quote at 15:40; its point moves until the close.";

  it("rings only the series whose own inputs are live, and reads out only that series' line", () => {
    const { container } = render(
      <TimeSeriesChart label="Duel" data={data} series={series} provisional={[{ date: DEMO_VALUATION_DATE, label: benchmarkLine, keys: ["shadow"] }]} />
    );
    const rings = container.querySelectorAll("circle[data-provisional]");
    expect(rings).toHaveLength(1);
    expect(rings[0].getAttribute("stroke")).toContain("pine-benchmark");
    fireEvent.keyDown(screen.getByRole("group", { name: /^Duel\./ }), { key: "End" });
    expect(screen.getAllByText(benchmarkLine).length).toBeGreaterThan(0);
    expect(screen.queryByText(/^Live quotes at/)).not.toBeInTheDocument();
  });

  it("rings and reads out both groups by their own lines, and leaves out a line whose series is not drawn", () => {
    const both = [
      { date: DEMO_VALUATION_DATE, label: "Live quotes at 15:42; this point moves until the close.", keys: ["actual"] },
      { date: DEMO_VALUATION_DATE, label: benchmarkLine, keys: ["shadow"] }
    ];
    const { container, rerender } = render(<TimeSeriesChart label="Duel" data={data} series={series} provisional={both} />);
    expect(container.querySelectorAll("circle[data-provisional]")).toHaveLength(2);
    fireEvent.keyDown(screen.getByRole("group", { name: /^Duel\./ }), { key: "End" });
    expect(screen.getAllByText(benchmarkLine).length).toBeGreaterThan(0);
    expect(screen.getAllByText("Live quotes at 15:42; this point moves until the close.").length).toBeGreaterThan(0);
    rerender(<TimeSeriesChart label="Duel" data={data} series={series.slice(0, 1)} provisional={both} />);
    expect(container.querySelectorAll("circle[data-provisional]")).toHaveLength(1);
    expect(screen.queryByText(benchmarkLine)).not.toBeInTheDocument();
  });
});

describe("a live benchmark beside a portfolio valued from closes (WP31)", () => {
  const mark = demoBenchmarkLiveMark("live")!;

  it("names the benchmark's own point and only while the view ends on the valuation date", () => {
    expect(benchmarkProvisionalLabel(mark, "FTSE All-World")).toBe("FTSE All-World: live quote at 15:40; its point moves until the close.");
    expect(benchmarkProvisionalLabel({ quote: null, rates: [{ currency: "USD", rate: "0.8", quotedAt: "x", localTime: "15:41" }] }, "S&P 500")).toBe(
      "S&P 500: live exchange rate; its point can move until tomorrow."
    );
    expect(benchmarkLiveOfView({ live: mark }, demoQuery)).toEqual(mark);
    expect(benchmarkLiveOfView({ live: mark }, { ...demoQuery, period: { ...demoQuery.period, end: "2026-10-30" } })).toBeNull();
    expect(benchmarkLiveOfView({ live: null }, demoQuery)).toBeNull();
  });

  it("rings the shadow's last point, not the portfolio's, on Performance", () => {
    expect(demoPerformance.query.live).toBeNull();
    const data = withDuelLive(demoPerformance, mark);
    const { container } = render(<PerformanceView data={data} filters={demoFilters} trust={demoTrust} trustError={null} accountNames={names} linkQuery="" />);
    const rings = container.querySelectorAll("circle[data-provisional]");
    expect(rings).toHaveLength(1);
    expect(rings[0].getAttribute("stroke")).toContain("pine-benchmark");
    expect(container.querySelector("[data-live-tag]")).toBeNull();
  });

  it("rings the benchmark's return line, not the portfolio's, on Overview's return chart", () => {
    nav.params = new URLSearchParams("growth=return");
    const data = withBenchmarkLive(demoOverview, mark);
    const { container } = render(
      <OverviewView data={data} filters={demoFilters} accountNames={names} links={{ linkQuery: "", performance: "/p", holdings: "/h", diversification: "/d" }} />
    );
    const lead = screen.getByRole("region", { name: "Return and growth" });
    const rings = lead.querySelectorAll("circle[data-provisional]");
    expect(rings).toHaveLength(1);
    expect(rings[0].getAttribute("stroke")).toContain("pine-benchmark");
    expect(container.querySelector("[data-live-tag]")).toBeNull();
  });
});

describe("Overview with live prices", () => {
  const view = (state: DemoLiveState) =>
    render(<OverviewView data={demoLiveOverview(state)} filters={demoFilters} accountNames={names} links={{ linkQuery: "", performance: "/performance", holdings: "/holdings", diversification: "/diversification" }} />);

  it("tags the return, the value, and the gain, and draws today's growth point as provisional", () => {
    const { container } = view("live");
    const summary = screen.getByRole("region", { name: "Summary" });
    expect(within(summary).getAllByTitle("Includes live quotes at 15:42.")).toHaveLength(2);
    const lead = screen.getByRole("region", { name: "Return and growth" });
    expect(within(lead).getByTitle("Includes live quotes at 15:42.")).toBeInTheDocument();
    expect(container.querySelector("circle[data-provisional]")).not.toBeNull();
  });

  it("tags nothing on the closing fixture, or when the view ends before the valuation date", () => {
    const { container, unmount } = render(
      <OverviewView data={demoOverview} filters={demoFilters} accountNames={names} links={{ linkQuery: "", performance: "/p", holdings: "/h", diversification: "/d" }} />
    );
    expect(container.querySelector("[data-live-tag]")).toBeNull();
    unmount();
    const earlier = demoLiveOverview("live");
    render(
      <OverviewView
        data={{ ...earlier, query: { ...earlier.query, period: { ...earlier.query.period, end: "2026-10-30" } } }}
        filters={demoFilters}
        accountNames={names}
        links={{ linkQuery: "", performance: "/p", holdings: "/h", diversification: "/d" }}
      />
    );
    expect(document.querySelector("[data-live-tag]")).toBeNull();
    expect(document.querySelector("circle[data-provisional]")).toBeNull();
  });

  it("titles the tag by the live rates when only rates are live", () => {
    view("ratesOnly");
    expect(screen.getAllByTitle("Includes live exchange rates at 15:41.").length).toBe(3);
  });
});

describe("Holdings with live prices", () => {
  it("marks live rows 'Live · 15:42' with the quote and rate in the title, and tags the total value", () => {
    const data = demoLiveHoldingsFor("live");
    // The valuation column set shows prices.
    nav.params = new URLSearchParams("cols=valuation");
    render(<HoldingsView data={data} trust={demoLiveTrust("live")} linkQuery="" />);
    const summary = screen.getByRole("region", { name: "Register summary" });
    expect(within(summary).getByTitle("Includes live quotes at 15:42.")).toBeInTheDocument();
    const nvda = data.rows.find((r) => r.instrumentId === "demo-ins-nvda")!;
    const row = screen.getAllByRole("row").find((r) => within(r).queryByRole("link", { name: `${nvda.name}, ${nvda.accountName}` }))!;
    expect(within(row).getByText("Live · 15:42")).toHaveAttribute("title", "Live quote · 15:42 · USD at live rate 0.7893 (15:41)");
    expect(within(row).getByText("20 Nov 2026")).toBeInTheDocument();
  });

  it("says 'Latest' after the session, and puts a delayed quote and a live rate alone in the title", () => {
    const after = demoLiveHoldingsFor("afterClose").rows.find((r) => r.liveQuote)!;
    expect(quoteShortText(after.liveQuote!)).toBe("Latest · 16:35");
    const delayed = demoLiveHoldingsFor("delayed").rows.find((r) => r.liveQuote?.delayed)!;
    expect(livePriceTitle(delayed)).toBe("Live quote · 15:27 · delayed");
    const rateOnly = demoLiveHoldingsFor("ratesOnly").rows.find((r) => r.liveRate)!;
    expect(livePriceTitle(rateOnly)).toBe("USD at live rate 0.7893 (15:41)");
    expect(livePriceTitle({ liveQuote: null, liveRate: null })).toBeNull();
  });

  it("keeps the live row's cells in the phone register", () => {
    nav.params = new URLSearchParams("cols=valuation");
    render(<HoldingsView data={demoLiveHoldingsFor("live")} trust={demoLiveTrust("live")} linkQuery="" />);
    const table = within(screen.getByRole("region", { name: "Positions table" })).getByRole("table");
    expect(table).toHaveClass("phone-register");
    const live = within(table).getAllByText(/^Live · 15:42$/);
    expect(live.length).toBeGreaterThan(0);
    // A <small> under the price, as every other price note, so the phone layout stacks it.
    for (const note of live) expect(note.tagName).toBe("SMALL");
  });
});

describe("Holding detail with live prices", () => {
  it("names the live quote and rate where it shows the last price, and ends the charts with a provisional point", () => {
    const detail = demoLiveHoldingDetail("live");
    const { container } = render(<HoldingDetailView detail={detail} trust={demoLiveTrust("live")} accountNames={names} />);
    const snapshot = screen.getByRole("region", { name: "Position snapshot" });
    expect(within(snapshot).getByText("Live quote · 15:42 · USD at live rate 15:41")).toBeInTheDocument();
    // The price line's end and the market value's end; book cost does not move with a quote.
    expect(container.querySelectorAll("circle[data-provisional]").length).toBe(2);
  });

  it("states the source of the live point in words, and a close converted live", () => {
    const detail = demoLiveHoldingDetail("live");
    const last = detail.priceSeries.at(-1)!;
    expect(last.source).toBe("MARKET_LIVE");
    expect(pricePointSourceText(last.source, last.date, detail.summary.lastPrice)).toBe("Live quote · 15:42 · USD at live rate 15:41");
    expect(pricePointSourceText("MARKET", "2026-11-13", detail.summary.lastPrice)).toBe("Market close");
    const rates = demoLiveHoldingDetail("ratesOnly");
    expect(lastPriceLiveText(rates.summary.lastPrice)).toMatch(/^As at \d+ \w+ 2026 · USD at live rate 15:41$/);
    expect(detailLive(rates)).toEqual({ quote: null, rates: [rates.summary.lastPrice!.liveRate] });
    expect(detailLive({ ...detail, query: { ...detail.query, period: { ...detail.query.period, end: "2026-10-30" } } })).toBeNull();
  });
});

describe("Performance with live prices", () => {
  it("tags the period rows that end today and draws the shadow chart's last point as provisional", () => {
    const data = demoLivePerformance("live");
    const { container } = render(<PerformanceView data={data} filters={demoFilters} trust={demoLiveTrust("live")} trustError={null} accountNames={names} linkQuery="" />);
    const endingToday = data.periodTable.filter((r) => r.end === DEMO_VALUATION_DATE);
    expect(endingToday.length).toBeGreaterThan(0);
    const table = within(screen.getByRole("region", { name: "Period detail" })).getByRole("table");
    expect(within(table).getAllByTitle("Includes live quotes at 15:42.")).toHaveLength(endingToday.length);
    expect(container.querySelector("circle[data-provisional]")).not.toBeNull();
  });
});

describe("the live fixtures", () => {
  it("move quoted positions to MARKET_LIVE without changing the market-priced value", () => {
    for (const state of ["live", "delayed", "afterClose", "ratesOnly"] as const) {
      const trust = demoLiveTrust(state);
      expect(trust.coverage.marketValue).toBe(demoTrust.coverage.marketValue);
      const sum = Number(trust.coverage.bySource.MARKET) + Number(trust.coverage.bySource.MARKET_LIVE);
      expect(sum).toBeCloseTo(Number(demoTrust.coverage.bySource.MARKET), 2);
      expect(trust.coverage.live).toMatchObject(demoLiveMark(state));
    }
    expect(demoLiveMark("delayed").quote).toMatchObject({ localTime: "15:42", sessionOpen: true, delayed: true });
    expect(demoLiveMark("ratesOnly")).toEqual({ quote: null, rates: [expect.objectContaining({ currency: "USD" })] });
  });
});
