// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { addDays } from "@/lib/analytics/dates";
import { clusterRailMarkers } from "@/components/analytics/shared/chart-utils";
import { railClusterText, type ChartMarker } from "@/components/analytics/shared/TimeSeriesChart";
import { cashFlowTable, GrowthPanel } from "@/components/analytics/overview/GrowthPanel";
import { demoFilters, demoOverview } from "@/lib/analytics/fixtures/demo";
import type { FlowMarker } from "@/lib/analytics/types";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams()
}));

afterEach(() => cleanup());

const names = Object.fromEntries(demoFilters.accounts.map((a) => [a.id, a.name]));
const START = "2020-08-17";
const DAYS = 2287; // to 20 Nov 2026
/** Linear x over the window at a given plot width, as the chart's time scale does. */
const xAt = (width: number) => (date: string) => {
  const t = (Date.parse(`${date}T00:00:00Z`) - Date.parse(`${START}T00:00:00Z`)) / 86_400_000;
  return (t / (DAYS - 1)) * width;
};

function marker(date: string, kind: "up" | "down", count = 1): ChartMarker {
  return { date, kind, count, label: `${kind === "up" ? "Deposit" : "Withdrawal"} £100.00 · Account` };
}

describe("flow rail clustering", () => {
  it("keeps a few well-spaced flows as single marks in their own lanes", () => {
    const markers = [marker("2020-08-17", "up"), marker("2022-01-10", "up"), marker("2023-06-01", "down"), marker("2026-11-20", "up")];
    const clusters = clusterRailMarkers(markers, xAt(1000), 9);
    expect(clusters).toHaveLength(4);
    expect(clusters.every((c) => c.members.length === 1)).toBe(true);
    expect(clusters.map((c) => c.kind)).toEqual(["up", "up", "down", "up"]);
  });

  it("never merges a deposit with a withdrawal on the same day", () => {
    const clusters = clusterRailMarkers([marker("2024-03-01", "up"), marker("2024-03-01", "down")], xAt(390), 9);
    expect(clusters.map((c) => c.kind)).toEqual(["up", "down"]);
    expect(clusters[0].x).toBe(clusters[1].x);
  });

  it("bounds a few hundred flows at the rendered width with no colliding marks", () => {
    // Two deposits a week for six years and a monthly withdrawal: 700+ markers.
    const markers: ChartMarker[] = [];
    for (let d = 0; d < DAYS; d += 3) markers.push(marker(addDays(START, d), "up", 1 + (d % 4)));
    for (let d = 15; d < DAYS; d += 30) markers.push(marker(addDays(START, d), "down"));
    expect(markers.length).toBeGreaterThan(700);
    for (const width of [300, 600, 1100]) {
      const clusters = clusterRailMarkers(markers, xAt(width), 9);
      // Every marker is in exactly one cluster, of its own direction.
      const seen = clusters.flatMap((c) => c.members);
      expect(seen.sort((a, b) => a - b)).toEqual(markers.map((_, i) => i));
      for (const c of clusters) expect(c.members.every((i) => (markers[i].kind === "up") === (c.kind === "up"))).toBe(true);
      // Same-direction marks are at least the minimum gap apart, so the count is bounded by the width.
      for (const kind of ["up", "down"] as const) {
        const xs = clusters.filter((c) => c.kind === kind).map((c) => c.x);
        for (let i = 1; i < xs.length; i++) expect(xs[i] - xs[i - 1]).toBeGreaterThanOrEqual(9);
        expect(xs.length).toBeLessThanOrEqual(Math.floor(width / 9) + 1);
      }
      // Entries are preserved.
      expect(clusters.reduce((s, c) => s + c.entries, 0)).toBe(markers.reduce((s, m) => s + (m.count ?? 1), 0));
    }
  });

  it("describes a cluster by direction, date range, entries and its member flows", () => {
    const markers = [marker("2024-03-01", "up", 2), marker("2024-03-04", "up"), marker("2024-03-05", "up"), marker("2024-03-06", "up"), marker("2024-03-07", "up"), marker("2024-03-08", "up")];
    const [cluster] = clusterRailMarkers(markers, xAt(300), 9);
    const text = railClusterText(cluster, markers);
    expect(text.title).toBe("Deposits · 1 Mar 2024 – 8 Mar 2024");
    expect(text.subtitle).toBe("7 entries in 6 account-days");
    expect(text.lines[0]).toBe("1 Mar · Deposit £100.00 · Account (2 entries)");
    expect(text.lines).toHaveLength(5);
    expect(text.more).toBe("and 1 more; every flow is in View figures");
    const single = railClusterText(clusterRailMarkers([marker("2024-03-01", "down")], xAt(300), 9)[0], [marker("2024-03-01", "down")]);
    expect(single).toEqual({ title: "Withdrawal · 1 Mar 2024", subtitle: "1 entry", lines: ["Withdrawal £100.00 · Account"], more: null });
  });
});

describe("Cash flows table", () => {
  it("lists every flow marker with its date, account, direction, signed GBP and entries", () => {
    const flows: FlowMarker[] = demoOverview.growth.flows;
    const table = cashFlowTable(flows, names);
    expect(table.caption).toBe("Cash flows");
    expect(table.rows).toHaveLength(flows.length);
    const withdrawal = flows.find((f) => f.kind === "WITHDRAWAL")!;
    const row = table.rows.find((r) => r.key === `${withdrawal.date}|${withdrawal.accountId}|WITHDRAWAL`)!;
    expect(row.cells[0]).toBe(names[withdrawal.accountId]);
    expect(row.cells[1]).toBe("▽ Withdrawal");
    expect(String(row.cells[2]).startsWith("−£")).toBe(true);
    expect(row.cells[3]).toBe(String(withdrawal.count));
  });

  it("sits in the growth chart's View figures disclosure in every mode", () => {
    render(<GrowthPanel growth={demoOverview.growth} midHistory={false} benchmark={{ name: "FTSE All-World (VWRP)", symbol: "VWRP.L" }} accountNames={names} error={null} />);
    fireEvent.click(screen.getByText("View figures"));
    const region = screen.getByRole("region", { name: "Cash flows" });
    expect(within(region).getAllByRole("row")).toHaveLength(demoOverview.growth.flows.length + 1);
    expect(screen.getByRole("heading", { name: "Cash flows", level: 3 })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Return %" }));
    expect(screen.getByRole("region", { name: "Cash flows" })).toBeInTheDocument();
  });
});
