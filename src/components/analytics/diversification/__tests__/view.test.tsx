// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { demoDiversification, demoFilters, demoTrust } from "@/lib/analytics/fixtures/demo";
import type { AllocationSlice, DiversificationData, TrustSummary } from "@/lib/analytics/types";
import { formatGbp, formatWeight } from "@/lib/ui/format";
import { DiversificationView } from "@/components/analytics/diversification/DiversificationView";
import { ConcentrationPanel } from "@/components/analytics/diversification/ConcentrationPanel";
import { OTHER_BUCKET } from "@/components/analytics/diversification/allocation";

const nav = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => nav,
  usePathname: () => "/diversification",
  useSearchParams: () => new URLSearchParams()
}));
vi.mock("@/components/SnapTradeSyncPanel", () => ({ SnapTradeSyncPanel: () => null }));
// Charts measure their container; give them a desktop width in jsdom.
vi.mock("@/components/analytics/shared/useElementWidth", () => ({ useElementWidth: () => ({ ref: { current: null }, width: 700 }) }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState(null, "", "/");
});

const names = Object.fromEntries(demoFilters.accounts.map((a) => [a.id, a.name]));

function view(data: DiversificationData = demoDiversification, trust: TrustSummary = demoTrust, initial: { slice?: string | null; colour?: "category" | "return"; edit?: string | null } = {}) {
  return render(
    <DiversificationView
      data={data}
      trust={trust}
      accountNames={names}
      linkQuery="period=1Y"
      snapTrade={false}
      initial={{ slice: initial.slice ?? null, colour: initial.colour ?? "category", edit: initial.edit ?? null }}
    />
  );
}

const map = () => screen.getByRole("group", { name: /^Allocation map by/ });
const tile = (name: RegExp) => within(map()).getByRole("button", { name });

describe("Diversification page", () => {
  it("renders every section in design order with ordered headings", () => {
    view();
    expect(screen.getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual([
      "Allocation map",
      "Concentration",
      "Fund-level view",
      "Sector breakdown",
      "Allocation over time",
      "Single stocks and funds",
      "Largest positions",
      "Classification editor"
    ]);
    expect(screen.getByText("Look-through · v2")).toBeInTheDocument();
    expect(screen.getByText("Each fund counts as one holding. Sector and region describe the fund as a whole.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /look-through/i })).not.toBeInTheDocument();
  });

  it("draws one tile per visible category with Other last and labels the large tiles", () => {
    view();
    const tiles = within(map()).getAllByRole("button");
    expect(tiles).toHaveLength(8);
    expect(tiles[0]).toHaveTextContent("Information technology");
    expect(tiles[0]).toHaveTextContent("51.5%");
    expect(tiles[7]).toHaveAttribute("data-tile-key", OTHER_BUCKET);
    expect(screen.getByText(/4 smaller categories share the Other tile/)).toBeInTheDocument();
  });

  it("reveals a tile's constituents with weights of the whole portfolio, not of the group", () => {
    view();
    fireEvent.click(tile(/^Information technology/));
    expect(tile(/^Information technology/)).toHaveAttribute("aria-pressed", "true");
    const panel = screen.getAllByRole("region", { name: "Holdings in Information technology" })[0];
    const slice = demoDiversification.breakdowns.sector[0];
    const rows = within(panel).getAllByRole("row").slice(1);
    expect(rows).toHaveLength(slice.members.length);
    // Weights come straight from the DTO (portfolio denominator): Microsoft 12.38%, not 24% of the group.
    expect(rows[0]).toHaveTextContent(slice.members[0].name);
    expect(rows[0]).toHaveTextContent(formatWeight(slice.members[0].weight, 2));
    expect(within(rows[0]).getByRole("link", { name: slice.members[0].name })).toHaveAttribute("href", `/holdings/${slice.members[0].instrumentId}?period=1Y`);
    expect(screen.getAllByText(/Weights are shares of the whole portfolio/).length).toBeGreaterThan(0);
    // The same selection expands the breakdown row.
    expect(screen.getByRole("button", { name: "Information technology", expanded: true })).toBeInTheDocument();
  });

  it("opens Other's smaller groups, drills into one and clears", () => {
    view();
    fireEvent.click(within(map()).getAllByRole("button").at(-1)!);
    const other = screen.getByRole("region", { name: "Groups inside Other" });
    expect(within(other).getAllByRole("row").slice(1).map((r) => within(r).getByRole("rowheader").textContent)).toEqual(["Health care", "Utilities", "Consumer staples", "Unclassified"]);
    fireEvent.click(within(other).getByRole("button", { name: "Utilities" }));
    expect(screen.getByText(/Shown inside Other on the map/)).toBeInTheDocument();
    // A folded bucket keeps Other highlighted on the map.
    expect(within(map()).getAllByRole("button").at(-1)).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(screen.queryByText(/Shown inside Other on the map/)).not.toBeInTheDocument();
    expect(within(map()).getAllByRole("button").every((b) => b.getAttribute("aria-pressed") === "false")).toBe(true);
  });

  it("selecting a breakdown row reveals its members and mirrors the selection into the URL", () => {
    const spy = vi.spyOn(window.history, "replaceState");
    view();
    fireEvent.click(screen.getByRole("button", { name: "Cash", expanded: false }));
    expect(spy).toHaveBeenLastCalledWith(null, "", "/?slice=CASH");
    const cash = demoDiversification.breakdowns.sector.find((s) => s.isCash)!;
    const regions = screen.getAllByRole("region", { name: "Holdings in Cash" });
    expect(within(regions[0]).getAllByRole("row")).toHaveLength(cash.members.length + 1);
    expect(tile(/^Cash/)).toHaveAttribute("aria-pressed", "true");
    spy.mockRestore();
  });

  it("prints every bucket with a total row that ties to the portfolio, and Unclassified as a real bucket", () => {
    view();
    const table = screen.getByRole("region", { name: "Sector breakdown table" });
    const body = within(table).getAllByRole("row");
    expect(body).toHaveLength(demoDiversification.breakdowns.sector.length + 2);
    expect(body.at(-1)).toHaveTextContent(`Total100.00%${formatGbp(demoDiversification.total, { decimals: 2 })}`);
    expect(within(table).getByRole("button", { name: "Unclassified" })).toBeInTheDocument();
    // One legend for the shared Other swatch, and a screen-reader note on each folded row.
    expect(within(table).getAllByText(", in Other on the map")).toHaveLength(4);
    expect(screen.getByText("Other on map: rows with this swatch share the map’s Other tile.")).toBeInTheDocument();
  });

  it("caps a long breakdown on desktop with a sticky total and a visible full-table toggle", () => {
    const holding = demoDiversification.breakdowns.holding;
    expect(holding.length).toBeGreaterThan(12);
    view({ ...demoDiversification, dimension: "holding" });
    const region = screen.getByRole("region", { name: "Holding breakdown table" });
    expect(region).toHaveClass("laptop:max-h-[520px]");
    expect(within(region).getByRole("table")).toHaveClass("is-capped", "has-sticky-head");
    // Every constituent and the total stay in the table.
    expect(within(region).getAllByRole("row")).toHaveLength(holding.length + 2);
    const toggle = screen.getByRole("button", { name: `Show the full table (${holding.length} rows)` });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(region).not.toHaveClass("laptop:max-h-[520px]");
    expect(screen.getByRole("button", { name: "Show the shorter table" })).toHaveAttribute("aria-expanded", "true");
  });

  it("in return-colour mode prints each bucket's IRR and basis and uses a dash for cash and Other", () => {
    view(undefined, undefined, { colour: "return" });
    const table = screen.getByRole("region", { name: "Sector breakdown table" });
    expect(within(table).getByRole("columnheader", { name: "Return (IRR)" })).toBeInTheDocument();
    const it = within(table).getAllByRole("row")[1];
    expect(it).toHaveTextContent("+25.73%");
    expect(it).toHaveTextContent("annualised");
    expect(within(table).getAllByRole("row").find((r) => r.textContent?.startsWith("Cash"))).toHaveTextContent("Cash has no security return");
    expect(within(map()).getAllByRole("button").at(-1)).toHaveTextContent("—");
    expect(screen.getByRole("list", { name: "Return colour scale" })).toBeInTheDocument();
  });

  it("switching colour mode updates the map and the URL without a server round trip", () => {
    const spy = vi.spyOn(window.history, "replaceState");
    view();
    fireEvent.change(screen.getByLabelText("Tile colour"), { target: { value: "return" } });
    expect(spy).toHaveBeenLastCalledWith(null, "", "/?colour=return");
    expect(nav.push).not.toHaveBeenCalled();
    expect(tile(/^Information technology/)).toHaveTextContent("+25.7%");
    expect(screen.getByText("Area shows portfolio weight. Colour and signed figures show IRR.")).toBeInTheDocument();
    spy.mockRestore();
  });

  it("changing the dimension navigates with the server parameter", () => {
    view();
    fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "region" } });
    expect(nav.replace).toHaveBeenCalledWith("/diversification?dimension=region", { scroll: false });
  });

  it("shares colours between the history legend and the map", () => {
    view();
    const legend = screen.getAllByRole("list").find((l) => l.textContent?.includes("Information technology") && l.textContent?.includes("Other") && !l.getAttribute("aria-label"))!;
    const legendColours = within(legend).getAllByRole("listitem").map((li) => (li.querySelector(".swatch") as HTMLElement).style.background);
    const tileColours = within(map()).getAllByRole("button").map((b) => b.style.background);
    expect(legendColours).toEqual(tileColours);
  });

  it("shows unknown weights rather than renormalised ones when a holding has no price", () => {
    const trust: TrustSummary = { ...demoTrust, coverage: { ...demoTrust.coverage, complete: false, marketShare: null, unpricedCount: 2 } };
    view(demoDiversification, trust);
    expect(screen.getByText("Known values only: 2 holdings have no usable price, so weights are unknown.")).toBeInTheDocument();
    const concentration = screen.getByRole("region", { name: "Concentration" });
    expect(within(concentration).getByText("2 holdings have no usable price. Their weights are unknown.")).toBeInTheDocument();
    const table = screen.getByRole("region", { name: "Sector breakdown table" });
    expect(within(table).queryByText("51.47%")).not.toBeInTheDocument();
    expect(within(table).getByText("known values only")).toBeInTheDocument();
    expect(tile(/^Information technology/)).toHaveTextContent(formatGbp(demoDiversification.breakdowns.sector[0].value));
  });

  it("replaces the map and the stack with signed rows when cash is negative", () => {
    const slices: AllocationSlice[] = [
      { ...demoDiversification.breakdowns.sector[0], weight: 1.1 },
      { ...demoDiversification.breakdowns.sector.find((s) => s.isCash)!, value: "-28000.00", weight: -0.1 }
    ];
    view({ ...demoDiversification, breakdowns: { ...demoDiversification.breakdowns, sector: slices } });
    expect(screen.queryByRole("group", { name: /^Allocation map by/ })).not.toBeInTheDocument();
    const rows = screen.getByRole("list", { name: "Signed values by group" });
    expect(rows).toHaveTextContent("−£28,000");
    expect(screen.getByText(/would make a 100% stack misleading/)).toBeInTheDocument();
  });

  it("isolates a failed section and keeps the rest", () => {
    view({ ...demoDiversification, errors: [{ section: "overTime", message: "History could not be computed.", lastSuccessfulAt: null }] });
    expect(screen.getByText("Couldn’t load allocation over time")).toBeInTheDocument();
    expect(screen.getByRole("group", { name: /^Allocation map by/ })).toBeInTheDocument();
  });
});

describe("Concentration", () => {
  const c = demoDiversification.concentration;
  it("shows effective holdings, top shares and the threshold flag", () => {
    render(<ConcentrationPanel concentration={c} complete unpricedCount={0} error={null} />);
    expect(screen.getByText("12.5")).toBeInTheDocument();
    expect(screen.getByText("Effective holdings across 21 open positions.")).toBeInTheDocument();
    expect(screen.getByText("Top 10 holdings")).toBeInTheDocument();
    expect(screen.getByText("Over 10% of portfolio")).toBeInTheDocument();
    expect(screen.getByText(/MSFT, NVDA, VUAG/)).toBeInTheDocument();
  });

  it("uses all available holdings with fewer than ten and one holding gives 1.0", () => {
    const one = { ...c, effectiveN: 1, instrumentCount: 1, top1: 0.8, top5: 0.8, top10: 0.8, largest: c.largest.slice(0, 1), overThreshold: [{ ...c.overThreshold[0], weight: 0.8 }] };
    render(<ConcentrationPanel concentration={one} complete unpricedCount={0} error={null} />);
    expect(screen.getByText("1.0")).toBeInTheDocument();
    expect(screen.getByText("Top holding")).toBeInTheDocument();
    expect(screen.queryByText(/Top 5/)).not.toBeInTheDocument();
    expect(screen.getByText("Effective holdings across 1 open position.")).toBeInTheDocument();
    cleanup();
    const three = { ...c, instrumentCount: 3, largest: c.largest.slice(0, 3) };
    render(<ConcentrationPanel concentration={three} complete unpricedCount={0} error={null} />);
    expect(screen.getByText("All 3 holdings")).toBeInTheDocument();
    expect(screen.queryByText(/Top 10/)).not.toBeInTheDocument();
  });

  it("gives a dash and no flag for cash only", () => {
    const cash = { ...c, effectiveN: null, instrumentCount: 0, top1: 0, top5: 0, top10: 0, largest: [], overThreshold: [] };
    render(<ConcentrationPanel concentration={cash} complete unpricedCount={0} error={null} />);
    expect(screen.getByText("—")).toBeInTheDocument();
    expect(screen.getByText(/the portfolio is all cash/)).toBeInTheDocument();
    expect(screen.queryByText(/of portfolio/)).not.toBeInTheDocument();
  });
});
