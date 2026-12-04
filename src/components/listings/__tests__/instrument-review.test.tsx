// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstrumentReview } from "@/components/listings/InstrumentReview";
import type { InstrumentReviewPage } from "@/lib/listings/types";
import {
  ROW_NO_LISTING,
  ROW_PENDING,
  allMatchedInstrumentReview,
  alternative,
  demoInstrumentReview,
  emptyInstrumentReview,
  marketDataOffReview,
  passedEvidence
} from "@/lib/listings/fixtures";
import { SEARCH_STORAGE_KEY } from "@/components/listings/review-model";
import { actionsOf, json, listedNames, rowOf, routeFetch } from "./harness";

const nav = vi.hoisted(() => ({ search: "", listeners: new Set<() => void>(), refresh: vi.fn() }));
vi.mock("next/navigation", async () => {
  const React = await import("react");
  return {
    useRouter: () => ({ refresh: nav.refresh, push: vi.fn(), replace: vi.fn() }),
    usePathname: () => "/instruments",
    useSearchParams: () => {
      const [, force] = React.useReducer((n: number) => n + 1, 0);
      React.useEffect(() => {
        nav.listeners.add(force);
        return () => {
          nav.listeners.delete(force);
        };
      }, []);
      return new URLSearchParams(nav.search);
    }
  };
});

let replaceState: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  nav.search = "";
  nav.refresh.mockReset();
  window.sessionStorage.clear();
  replaceState = vi.spyOn(window.history, "replaceState").mockImplementation((_data, _unused, url) => {
    nav.search = new URL(String(url), "http://localhost").search;
    nav.listeners.forEach((listener) => listener());
  });
  vi.stubGlobal("fetch", routeFetch({}));
});
afterEach(() => {
  cleanup();
  replaceState.mockRestore();
  vi.unstubAllGlobals();
});

const show = (page: InstrumentReviewPage) => render(<InstrumentReview page={page} />);

describe("InstrumentReview page states", () => {
  it("with no instruments, invites an import", () => {
    show(emptyInstrumentReview);
    expect(screen.getByText("Add transactions to see how they are priced")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Go to Imports" })).toHaveAttribute("href", "/imports");
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("leads with what wants a look: the metric strip and the default filter", () => {
    show(demoInstrumentReview);
    const strip = screen.getByRole("region", { name: "How your instruments are priced" });
    const figure = (label: string) => within(strip).getByText(label).parentElement!.nextElementSibling;
    expect(figure("Want a look")).toHaveTextContent("3");
    expect(figure("Matched")).toHaveTextContent("1");
    expect(figure("Your choices")).toHaveTextContent("2");
    expect(figure("Ledger prices")).toHaveTextContent("1");
    expect(screen.getByRole("button", { name: "Want a look (3)" })).toHaveAttribute("aria-pressed", "true");
    expect(listedNames()).toEqual(["Harbourline Global Equity Index Fund", "Quillfield Robotics Inc.", "Saltmarsh Water plc"]);
    // Evidence in words, with a mark that never relies on colour.
    expect(within(rowOf("Harbourline Global Equity Index Fund")).getByText(/one of them is probably in pence/)).toBeInTheDocument();
    expect(within(rowOf("Harbourline Global Equity Index Fund")).getByText("Disagrees with your trades:")).toBeInTheDocument();
    expect(screen.getByText(/1 instrument is still being matched/)).toBeInTheDocument();
  });

  it("moves between filters in the URL and keeps the text filter out of it", () => {
    show(demoInstrumentReview);
    fireEvent.click(screen.getByRole("button", { name: "All (10)" }));
    expect(nav.search).toBe("?show=all");
    expect(listedNames()).toHaveLength(10);
    fireEvent.change(screen.getByRole("searchbox", { name: /Find an instrument/ }), { target: { value: "corvid" } });
    expect(listedNames()).toEqual(["Corvid Semiconductor Corp."]);
    expect(nav.search).toBe("?show=all");
    expect(window.sessionStorage.getItem(SEARCH_STORAGE_KEY)).toBe("corvid");
    fireEvent.click(screen.getByRole("button", { name: "Closed (2)" }));
    expect(screen.getByText("No instruments match “corvid”.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(listedNames()).toEqual(["Ashgrove Holdings plc", "Tidewell Energy Trust"]);
  });

  it("restores the text filter saved in this tab", () => {
    window.sessionStorage.setItem(SEARCH_STORAGE_KEY, "saltmarsh");
    show(demoInstrumentReview);
    expect(listedNames()).toEqual(["Saltmarsh Water plc"]);
  });

  it("when everything is fine, says so and shows the open positions", () => {
    show(allMatchedInstrumentReview);
    expect(screen.getByText(/Nothing wants a look\. Every instrument you hold/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open (2)" })).toHaveAttribute("aria-pressed", "true");
    expect(listedNames()).toEqual(["Corvid Semiconductor Corp.", "Fernhollow Sustainable Bond Fund"]);
    fireEvent.click(screen.getByRole("button", { name: "Want a look (0)" }));
    expect(screen.getByText("Nothing wants a look")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show open positions" }));
    expect(listedNames()).toHaveLength(2);
  });

  it("does not say every instrument is priced while one the user holds is still being matched", () => {
    show({
      ...allMatchedInstrumentReview,
      rows: [...allMatchedInstrumentReview.rows, ROW_PENDING],
      counts: { ...allMatchedInstrumentReview.counts, total: allMatchedInstrumentReview.counts.total + 1, pending: 1 }
    });
    expect(screen.getByText("Nothing wants a look so far.")).toBeInTheDocument();
    expect(screen.queryByText(/Every instrument you hold is priced/)).not.toBeInTheDocument();
    expect(screen.getByText(/1 instrument is still being matched/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Want a look (0)" }));
    expect(screen.getByText("Nothing wants a look so far")).toBeInTheDocument();
    expect(screen.getByText("Nothing so far: 1 instrument you hold is still being matched.")).toBeInTheDocument();
  });

  it("with market data off, says every instrument is valued from trade prices and hides the listing controls", () => {
    show(marketDataOffReview);
    expect(screen.getByText("Market prices are switched off for this installation.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Change listing/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Confirm/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/Nothing wants a look/)).not.toBeInTheDocument();
  });

  it("shows the changes bar with Update now when the valuation is stale", () => {
    show({ ...demoInstrumentReview, valuationStale: true });
    expect(screen.getByText("Your changes apply at the next valuation build.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update now" })).toBeInTheDocument();
  });

  it("labels who chose each listing", () => {
    show(demoInstrumentReview);
    fireEvent.click(screen.getByRole("button", { name: "All (10)" }));
    expect(within(rowOf("Corvid Semiconductor Corp.")).getByText("Automatic")).toBeInTheDocument();
    expect(within(rowOf("Fernhollow Sustainable Bond Fund")).getByText("Your choice")).toBeInTheDocument();
    expect(within(rowOf("Ashgrove Holdings plc")).getByText("Set by an administrator")).toBeInTheDocument();
    expect(within(rowOf("Old Mill Workplace Pension Fund")).getByText("Your trade prices")).toBeInTheDocument();
    expect(within(rowOf("Brightwater Mining plc")).getByText("Being matched…")).toBeInTheDocument();
  });
});

describe("suggestions", () => {
  it("hides Suggest listings while suggestions are disabled", () => {
    show(demoInstrumentReview);
    fireEvent.click(actionsOf("Quillfield Robotics Inc.").getByRole("button", { name: /^Change listing/ }));
    expect(screen.queryByRole("button", { name: "Suggest listings" })).not.toBeInTheDocument();
  });

  it("asks once by itself for rows that want suggestions, one at a time, and adds the answers", async () => {
    const suggested = alternative("QFRB", { exchange: "NasdaqGS", quoteCurrency: "USD", origin: "SUGGESTION", foundBy: "model suggestion", confidence: "high", evidence: passedEvidence(5, 5) });
    const fetchMock = routeFetch({
      "POST /api/listings/suggest": () => json({ answer: "SUGGESTED", unavailableReason: null, published: false, valuationStale: false, row: { ...ROW_NO_LISTING, suggestible: false }, alternatives: [suggested] })
    });
    vi.stubGlobal("fetch", fetchMock);
    show({ ...demoInstrumentReview, suggestionsEnabled: true });
    await waitFor(() => expect(screen.queryByText(/Looking for listings for/)).not.toBeInTheDocument());
    expect(fetchMock).toHaveBeenCalledTimes(1);
    fireEvent.click(actionsOf("Quillfield Robotics Inc.").getByRole("button", { name: /^Change listing/ }));
    expect(screen.getByText("Found by model suggestion · high confidence")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Suggest listings" })).toBeInTheDocument();
  });
});

describe("a suggestion published while the page is open", () => {
  it("shows the changes bar, because the stored valuation predates the new listing", async () => {
    const matched = {
      ...ROW_NO_LISTING,
      suggestible: false,
      listing: { symbol: "QFRB", exchange: "NasdaqGS", quoteCurrency: "USD", source: "AUTOMATIC" as const, lastCloseDate: "2026-12-03" },
      evidence: passedEvidence(5, 5),
      state: "MATCHED" as const,
      reason: null,
      attention: false
    };
    vi.stubGlobal("fetch", routeFetch({ "POST /api/listings/suggest": () => json({ answer: "SUGGESTED", unavailableReason: null, published: true, valuationStale: true, row: matched, alternatives: [] }) }));
    show({ ...demoInstrumentReview, suggestionsEnabled: true });
    expect(screen.queryByText("Your changes apply at the next valuation build.")).not.toBeInTheDocument();
    expect(await screen.findByText("Your changes apply at the next valuation build.")).toBeInTheDocument();
    // The row left "Want a look" and joined the matched instruments the user holds.
    const strip = screen.getByRole("region", { name: "How your instruments are priced" });
    expect(within(strip).getByText("Want a look").parentElement!.nextElementSibling).toHaveTextContent("2");
    expect(within(strip).getByText("Matched").parentElement!.nextElementSibling).toHaveTextContent("2");
  });
});

describe("a pending action", () => {
  it("disables the button with its progress text and marks the row busy", async () => {
    let answer: (response: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      routeFetch({ "PUT /api/listings/choice": () => new Promise<Response>((resolve) => (answer = resolve)) })
    );
    show(demoInstrumentReview);
    fireEvent.click(actionsOf("Harbourline Global Equity Index Fund").getByRole("button", { name: /^Change listing/ }));
    fireEvent.click(screen.getByRole("radio", { name: /HGEF\.L/ }));
    fireEvent.click(screen.getByRole("button", { name: "Use this listing" }));
    const progress = await screen.findByRole("button", { name: "Fetching prices for HGEF.L…" });
    expect(progress).toBeDisabled();
    expect(rowOf("Harbourline Global Equity Index Fund")).toHaveAttribute("aria-busy", "true");
    await act(async () => answer(json({ error: "The price provider could not be reached. Try again later.", code: "PROVIDER_ERROR" }, 502)));
    expect(await screen.findByRole("alert")).toHaveTextContent("The price provider could not be reached. Try again later.");
    expect(rowOf("Harbourline Global Equity Index Fund")).not.toHaveAttribute("aria-busy");
  });
});
