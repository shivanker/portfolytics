// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { demoPerformance } from "@/lib/analytics/fixtures/demo";
import type { HoldingPerformanceRow } from "@/lib/analytics/types";
import { DecisionMap } from "@/components/analytics/performance/DecisionMap";
import { returnFigure } from "./state-fixtures";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/performance",
  useSearchParams: () => new URLSearchParams()
}));
// Give the plot a measured width so the SVG renders in jsdom.
vi.mock("@/components/analytics/shared/useElementWidth", () => ({ useElementWidth: () => ({ ref: { current: null }, width: 600 }) }));

afterEach(() => cleanup());

function holding(name: string, irr: number, capital = "1000.00"): HoldingPerformanceRow {
  return { ...demoPerformance.holdings[0], instrumentId: `id-${name}`, name, symbol: name.toUpperCase(), capitalDeployed: capital, holdingDays: 500, isOpen: false, estimated: false, irr: returnFigure(irr, { annualised: true }) };
}

describe("decision map scale", () => {
  const rows = [holding("Outlier", 31.7), ...Array.from({ length: 12 }, (_, i) => holding(`Ordinary ${i}`, -0.25 + i * 0.05))];

  it("pins an extreme IRR at the top edge, keeps the rest readable, and says so in the legend", () => {
    const { container } = render(<DecisionMap holdings={rows} linkQuery="" error={null} />);
    const circles = [...container.querySelectorAll("svg circle")].filter((c) => c.getAttribute("r") !== "4.4" && c.getAttribute("r") !== "4.2");
    const ys = circles.map((c) => Number(c.getAttribute("cy")));
    const top = Math.min(...ys);
    // Exactly one bubble sits on the top edge; the ordinary ones spread over real height.
    expect(ys.filter((y) => y === top)).toHaveLength(1);
    const ordinary = ys.filter((y) => y !== top);
    expect(Math.max(...ordinary) - Math.min(...ordinary)).toBeGreaterThan(20);
    // The axis does not stretch to thousands of percent.
    expect(screen.queryByText("3000%")).not.toBeInTheDocument();
    expect(screen.getByText(/Off the scale · pinned at the edge/)).toBeInTheDocument();
    expect(screen.getByText(/1 position is beyond the vertical scale and pinned at its edge/)).toBeInTheDocument();
    // The table alternative shows the true value and marks it.
    fireEvent.click(screen.getByText("View figures"));
    const table = screen.getByRole("region", { name: "Positions held a year or more" });
    expect(within(table).getByText("+3,170.00% · off the scale")).toBeInTheDocument();
    expect(within(table).getAllByRole("row")).toHaveLength(rows.length + 1);
  });

  it("shows no pinned marker when every point fits", () => {
    render(<DecisionMap holdings={rows.slice(1)} linkQuery="" error={null} />);
    expect(screen.queryByText(/Off the scale/)).not.toBeInTheDocument();
  });
});
