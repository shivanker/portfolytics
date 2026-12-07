// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { InstrumentReview } from "@/components/listings/InstrumentReview";
import type { InstrumentReviewPage, InstrumentReviewRow } from "@/lib/listings/types";
import { ROW_CHOSEN, ROW_NO_LISTING, ROW_PENCE, ROW_UNVERIFIED, alternative, demoInstrumentReview, failedEvidence, passedEvidence } from "@/lib/listings/fixtures";
import { actionsOf, bodiesOf, json, rowOf, routeFetch, type Handler } from "./harness";
import { PRICE_REFRESH_STORAGE_KEY } from "@/components/analytics/shared/UpdateNow";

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
let fetchMock: ReturnType<typeof routeFetch>;
function serve(handlers: Record<string, Handler>) {
  fetchMock = routeFetch(handlers);
  vi.stubGlobal("fetch", fetchMock);
}

beforeEach(() => {
  nav.search = "";
  nav.refresh.mockReset();
  window.sessionStorage.clear();
  // The demo page has a row still being matched, which starts the page-open preparation (WP32);
  // this tab ran it a moment ago, so its throttle holds it off unless a test is about it.
  window.sessionStorage.setItem(PRICE_REFRESH_STORAGE_KEY, String(Date.now()));
  replaceState = vi.spyOn(window.history, "replaceState").mockImplementation((_data, _unused, url) => {
    nav.search = new URL(String(url), "http://localhost").search;
    nav.listeners.forEach((listener) => listener());
  });
  serve({});
});
afterEach(() => {
  cleanup();
  replaceState.mockRestore();
  vi.unstubAllGlobals();
});

const HARBOURLINE = "Harbourline Global Equity Index Fund";
const show = (page: InstrumentReviewPage = demoInstrumentReview) => render(<InstrumentReview page={page} />);
const openPanel = (name: string) => fireEvent.click(actionsOf(name).getByRole("button", { name: /^Change listing/ }));
const panel = () => screen.getByRole("group", { name: /^Choose how/ });

/** Harbourline after the user chose a listing. */
function chosen(symbol: string, origin: "LOOKUP" | "CANDIDATE" | "CONFIRMED", evidence = passedEvidence(9, 9)): InstrumentReviewRow {
  return {
    ...ROW_PENCE,
    listing: { symbol, exchange: "London Stock Exchange", quoteCurrency: "GBP", source: "YOUR_CHOICE", lastCloseDate: "2026-12-03" },
    evidence,
    state: "CHOSEN",
    reason: evidence.outcome === "FAILED" ? "CHOSEN_LISTING_DISAGREES" : null,
    attention: false,
    choice: { kind: "LISTING", origin, revision: 1, chosenAt: "2026-12-04T09:00:00.000Z" }
  };
}

/** A browser drops focus from a control as it is disabled; jsdom keeps it there, so drop it by hand. */
function dropFocus() {
  const other = document.createElement("button");
  document.body.append(other);
  other.focus();
  other.blur();
  other.remove();
}

describe("the change panel", () => {
  it("opens as a disclosure, takes focus, and returns it to Change on Escape", async () => {
    show();
    const change = actionsOf(HARBOURLINE).getByRole("button", { name: /^Change listing/ });
    expect(change).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(change);
    expect(change).toHaveAttribute("aria-expanded", "true");
    expect(change).toHaveAttribute("aria-controls", panel().id);
    expect(screen.getByRole("heading", { name: `Choose how ${HARBOURLINE} is priced` })).toHaveFocus();
    // The listing in use, its alternatives with their evidence, and "No market price".
    const radios = within(panel()).getAllByRole("radio");
    expect(radios.map((radio) => radio.closest("label")?.textContent)).toEqual([
      expect.stringContaining("HGEI.L"),
      expect.stringContaining("HGEF.L"),
      expect.stringContaining("HGEI"),
      expect.stringContaining("No market price: use my own trade prices")
    ]);
    expect(radios[0]).toBeChecked();
    expect(within(panel()).getByText(/9 of your 9 trade prices fall within/)).toBeInTheDocument();
    fireEvent.keyDown(panel(), { key: "Escape" });
    expect(screen.queryByRole("group", { name: /^Choose how/ })).not.toBeInTheDocument();
    await waitFor(() => expect(change).toHaveFocus());
  });

  it("checks an alternative that has not been checked, keeping what found it", async () => {
    serve({
      "POST /api/listings/check": () => json({ alternative: alternative("HGEI", { exchange: "NYSE Arca", quoteCurrency: "USD", origin: "LOOKUP", foundBy: "your search", evidence: failedEvidence(1, 9) }) })
    });
    show();
    openPanel(HARBOURLINE);
    fireEvent.click(within(panel()).getByRole("button", { name: "Check HGEI against your trades" }));
    expect(await within(panel()).findByText("Only 1 of your 9 trade prices fall within this listing's prices on their days.", { selector: "span" })).toBeInTheDocument();
    expect(bodiesOf(fetchMock, "POST /api/listings/check")).toEqual([{ instrumentToken: "tok-harbourline", symbol: "HGEI" }]);
    expect(within(panel()).getByText("Found by the file's ticker")).toBeInTheDocument();
    expect(within(panel()).queryByRole("button", { name: "Check HGEI against your trades" })).not.toBeInTheDocument();
  });

  it("looks a listing up, selects the one the trades agree with, and saves it with its origin", async () => {
    serve({
      "POST /api/listings/lookup": () =>
        json({ query: "ISIN", incomplete: false, alternatives: [alternative("HGEU.DE", { exchange: "XETRA", quoteCurrency: "EUR", origin: "LOOKUP", foundBy: "your search", evidence: passedEvidence(9, 9) })] }),
      "PUT /api/listings/choice": () => json({ row: chosen("HGEU.DE", "LOOKUP"), valuationStale: true })
    });
    show();
    openPanel(HARBOURLINE);
    fireEvent.change(within(panel()).getByLabelText("Find a listing"), { target: { value: "  XX0000000017 " } });
    fireEvent.click(within(panel()).getByRole("button", { name: "Look up" }));
    expect(await within(panel()).findByText("Found 1 listing for ISIN XX0000000017. HGEU.DE matches your trades and is selected.")).toBeInTheDocument();
    expect(bodiesOf(fetchMock, "POST /api/listings/lookup")).toEqual([{ instrumentToken: "tok-harbourline", query: "XX0000000017" }]);
    expect(within(panel()).getByRole("radio", { name: /HGEU\.DE/ })).toBeChecked();

    fireEvent.click(within(panel()).getByRole("button", { name: "Use this listing" }));
    await waitFor(() => expect(screen.queryByRole("group", { name: /^Choose how/ })).not.toBeInTheDocument());
    expect(bodiesOf(fetchMock, "PUT /api/listings/choice")).toEqual([{ instrumentToken: "tok-harbourline", kind: "LISTING", symbol: "HGEU.DE", origin: "LOOKUP", expectedRevision: null }]);
    // The row stays in view under "Want a look", now the user's choice; the counts and the bar follow.
    const row = rowOf(HARBOURLINE);
    expect(within(row).getByText("HGEU.DE")).toBeInTheDocument();
    expect(within(row).getByText("Your choice")).toBeInTheDocument();
    expect(within(row).getByText("Saved")).toBeInTheDocument();
    expect(screen.getByText(`Saved. ${HARBOURLINE} is now priced from HGEU.DE.`)).toBeInTheDocument();
    expect(screen.getByText("Your changes apply at the next valuation build.")).toBeInTheDocument();
    const strip = screen.getByRole("region", { name: "How your instruments are priced" });
    expect(within(strip).getByText("Want a look").parentElement!.nextElementSibling).toHaveTextContent("2");
    expect(within(strip).getByText("Your choices").parentElement!.nextElementSibling).toHaveTextContent("3");
    // The list's own count agrees with the filter's: two still want a look, and the saved row is named apart.
    expect(screen.getByRole("button", { name: "Want a look (2)" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("table")).toHaveAccessibleName("Want a look: 2 instruments, plus 1 that no longer wants a look");
    await waitFor(() => expect(actionsOf(HARBOURLINE).getByRole("button", { name: /^Change listing/ })).toHaveFocus());
  });

  it("gives focus back to the control an action started from, so Escape still closes the panel", async () => {
    let answer: (response: Response) => void = () => {};
    serve({ "POST /api/listings/lookup": () => new Promise<Response>((resolve) => (answer = resolve)) });
    show();
    openPanel(HARBOURLINE);
    fireEvent.change(within(panel()).getByLabelText("Find a listing"), { target: { value: "HGEI.L" } });
    const lookUp = within(panel()).getByRole("button", { name: "Look up" });
    lookUp.focus();
    fireEvent.click(lookUp);
    const waiting = await within(panel()).findByRole("button", { name: "Looking up…" });
    expect(waiting).toBeDisabled();
    dropFocus();
    expect(document.body).toHaveFocus();
    answer(json({ query: "TICKER", incomplete: false, alternatives: [] }));
    expect(await within(panel()).findByText("No listings found for “HGEI.L”.")).toBeInTheDocument();
    await waitFor(() => expect(within(panel()).getByRole("button", { name: "Look up" })).toHaveFocus());
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("group", { name: /^Choose how/ })).not.toBeInTheDocument());
  });

  it("moves focus to the heading when the control an action started from is gone", async () => {
    let answer: (response: Response) => void = () => {};
    serve({ "POST /api/listings/check": () => new Promise<Response>((resolve) => (answer = resolve)) });
    show();
    openPanel(HARBOURLINE);
    const check = within(panel()).getByRole("button", { name: "Check HGEI against your trades" });
    check.focus();
    fireEvent.click(check);
    await waitFor(() => expect(check).toBeDisabled());
    dropFocus();
    expect(document.body).toHaveFocus();
    answer(json({ alternative: alternative("HGEI", { evidence: failedEvidence(1, 9) }) }));
    await waitFor(() => expect(within(panel()).queryByRole("button", { name: "Check HGEI against your trades" })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("heading", { name: `Choose how ${HARBOURLINE} is priced` })).toHaveFocus());
  });

  it("says when a lookup finds nothing, and shows the route's refusal as an alert", async () => {
    let calls = 0;
    serve({
      "POST /api/listings/lookup": () =>
        ++calls === 1
          ? json({ query: "TICKER", incomplete: false, alternatives: [] })
          : json({ error: "Enter a ticker (such as VUSA.L) or a 12-character ISIN.", code: "NOT_A_TICKER_OR_ISIN" }, 400)
    });
    show();
    openPanel(HARBOURLINE);
    const field = within(panel()).getByLabelText("Find a listing");
    fireEvent.change(field, { target: { value: "ZZZZ" } });
    fireEvent.click(within(panel()).getByRole("button", { name: "Look up" }));
    expect(await within(panel()).findByText("No listings found for “ZZZZ”.")).toBeInTheDocument();
    fireEvent.change(field, { target: { value: "not a ticker!" } });
    fireEvent.click(within(panel()).getByRole("button", { name: "Look up" }));
    expect(await within(panel()).findByRole("alert")).toHaveTextContent("Enter a ticker (such as VUSA.L) or a 12-character ISIN.");
  });

  it("requires the acknowledgement before keeping a listing the trades disagree with", async () => {
    serve({ "PUT /api/listings/choice": () => json({ row: chosen("HGEI.L", "CONFIRMED", failedEvidence(0, 9)), valuationStale: true }) });
    show();
    // Confirm on a disagreeing row opens the panel instead of saving.
    fireEvent.click(actionsOf(HARBOURLINE).getByRole("button", { name: `Confirm HGEI.L for ${HARBOURLINE}` }));
    expect(fetchMock).not.toHaveBeenCalled();
    const save = within(panel()).getByRole("button", { name: "Confirm this listing" });
    expect(save).toBeDisabled();
    const ack = within(panel()).getByRole("checkbox", { name: "Use it anyway: my trade prices do not match it" });
    fireEvent.click(ack);
    expect(save).toBeEnabled();
    // Choosing another listing clears the acknowledgement; a passing one needs none.
    fireEvent.click(within(panel()).getByRole("radio", { name: /HGEF\.L/ }));
    expect(within(panel()).queryByRole("checkbox")).not.toBeInTheDocument();
    fireEvent.click(within(panel()).getByRole("radio", { name: /HGEI\.L/ }));
    expect(within(panel()).getByRole("checkbox")).not.toBeChecked();
    fireEvent.click(within(panel()).getByRole("checkbox"));
    fireEvent.click(within(panel()).getByRole("button", { name: "Confirm this listing" }));
    await waitFor(() => expect(bodiesOf(fetchMock, "PUT /api/listings/choice")).toHaveLength(1));
    expect(bodiesOf(fetchMock, "PUT /api/listings/choice")[0]).toEqual({
      instrumentToken: "tok-harbourline",
      kind: "LISTING",
      symbol: "HGEI.L",
      origin: "CONFIRMED",
      expectedRevision: null,
      acknowledgeMismatch: true
    });
  });

  it("asks for the acknowledgement when the route finds the trades disagree", async () => {
    serve({
      "PUT /api/listings/choice": () => json({ error: "Your trade prices do not match HGEI.", code: "MISMATCH_NOT_ACKNOWLEDGED", evidence: failedEvidence(0, 9) }, 422)
    });
    show();
    openPanel(HARBOURLINE);
    fireEvent.click(within(panel()).getByRole("radio", { name: /^HGEI\b(?!\.)/ }));
    expect(within(panel()).queryByRole("checkbox")).not.toBeInTheDocument();
    fireEvent.click(within(panel()).getByRole("button", { name: "Use this listing" }));
    expect(await within(panel()).findByRole("alert")).toHaveTextContent("Your trade prices do not match HGEI.");
    expect(within(panel()).getByRole("checkbox", { name: "Use it anyway: my trade prices do not match it" })).not.toBeChecked();
    expect(within(panel()).getByRole("button", { name: "Use this listing" })).toBeDisabled();
  });

  it("on a stale save, reloads the row and keeps the selection to save again", async () => {
    let calls = 0;
    serve({
      "PUT /api/listings/choice": () =>
        ++calls === 1
          ? json({ error: "Your choice for this instrument changed in another window.", code: "REVISION_CONFLICT" }, 409)
          : json({ row: { ...ROW_CHOSEN, listing: null, evidence: null, state: "NO_MARKET_PRICE", choice: { kind: "NO_MARKET_DATA", origin: null, revision: 4, chosenAt: "2026-12-04T09:00:00.000Z" } }, valuationStale: true })
    });
    const view = show({ ...demoInstrumentReview, counts: { ...demoInstrumentReview.counts, attention: 0 } });
    openPanel("Fernhollow Sustainable Bond Fund");
    fireEvent.click(within(panel()).getByRole("radio", { name: /No market price/ }));
    fireEvent.click(within(panel()).getByRole("button", { name: "Use my trade prices" }));
    expect(await within(panel()).findByRole("alert")).toHaveTextContent(
      "Your choice for this instrument changed in another window. We reloaded this instrument and kept your selection, so you can save it again."
    );
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    expect(bodiesOf(fetchMock, "PUT /api/listings/choice")[0]).toMatchObject({ kind: "NO_MARKET_DATA", expectedRevision: 2 });

    // The refresh brings the row at its new revision; the panel stays open with the selection.
    const reloaded = { ...ROW_CHOSEN, choice: { ...ROW_CHOSEN.choice!, revision: 3 } };
    view.rerender(<InstrumentReview page={{ ...demoInstrumentReview, counts: { ...demoInstrumentReview.counts, attention: 0 }, rows: demoInstrumentReview.rows.map((row) => (row.instrumentToken === reloaded.instrumentToken ? reloaded : row)) }} />);
    expect(within(panel()).getByRole("radio", { name: /No market price/ })).toBeChecked();
    fireEvent.click(within(panel()).getByRole("button", { name: "Use my trade prices" }));
    await waitFor(() => expect(bodiesOf(fetchMock, "PUT /api/listings/choice")).toHaveLength(2));
    expect(bodiesOf(fetchMock, "PUT /api/listings/choice")[1]).toEqual({ instrumentToken: "tok-fernhollow", kind: "NO_MARKET_DATA", expectedRevision: 3 });
    expect(await screen.findByText("Saved. Fernhollow Sustainable Bond Fund is now valued from your own trade prices.")).toBeInTheDocument();
  });

  it("after a stale save, when another window chose the picked listing, shows it as the choice and offers nothing to save", async () => {
    serve({
      "POST /api/listings/lookup": () =>
        json({ query: "TICKER", incomplete: false, alternatives: [alternative("HGEU.DE", { exchange: "XETRA", quoteCurrency: "EUR", origin: "LOOKUP", foundBy: "your search", evidence: passedEvidence(9, 9) })] }),
      "PUT /api/listings/choice": () => json({ error: "Your choice for this instrument changed in another window.", code: "REVISION_CONFLICT" }, 409)
    });
    const view = show();
    openPanel(HARBOURLINE);
    fireEvent.change(within(panel()).getByLabelText("Find a listing"), { target: { value: "HGEU.DE" } });
    fireEvent.click(within(panel()).getByRole("button", { name: "Look up" }));
    await waitFor(() => expect(within(panel()).getByRole("radio", { name: /HGEU\.DE/ })).toBeChecked());
    fireEvent.click(within(panel()).getByRole("button", { name: "Use this listing" }));
    expect(await within(panel()).findByRole("alert")).toHaveTextContent("changed in another window");

    // The reload brings the row as the other window left it: HGEU.DE is now the listing in use.
    const reloaded = chosen("HGEU.DE", "LOOKUP");
    view.rerender(<InstrumentReview page={{ ...demoInstrumentReview, rows: demoInstrumentReview.rows.map((row) => (row.instrumentToken === reloaded.instrumentToken ? reloaded : row)) }} />);
    const current = within(panel()).getByRole("radio", { name: /HGEU\.DE/ });
    expect(current).toBeChecked();
    expect(within(panel()).getAllByRole("radio", { name: /HGEU\.DE/ })).toHaveLength(1);
    expect(within(panel()).getByText("In use now")).toBeInTheDocument();
    expect(within(panel()).getByRole("button", { name: "Already your choice" })).toBeDisabled();
    expect(bodiesOf(fetchMock, "PUT /api/listings/choice")).toHaveLength(1);
  });

  it("after a reload that drops the listing in use, asks for a listing to be chosen again", () => {
    const view = show();
    openPanel(HARBOURLINE);
    expect(within(panel()).getByRole("radio", { name: /HGEI\.L/ })).toBeChecked();
    const reloaded: InstrumentReviewRow = { ...ROW_PENCE, listing: null, evidence: null, state: "TO_REVIEW", reason: "NO_LISTING", alternatives: [] };
    view.rerender(<InstrumentReview page={{ ...demoInstrumentReview, rows: demoInstrumentReview.rows.map((row) => (row.instrumentToken === reloaded.instrumentToken ? reloaded : row)) }} />);
    expect(within(panel()).queryByRole("radio", { name: /HGEI\.L/ })).not.toBeInTheDocument();
    expect(within(panel()).getByRole("button", { name: "Choose a listing" })).toBeDisabled();
  });

  it("shows the changes bar when asking for suggestions left the valuation out of date", async () => {
    const matched: InstrumentReviewRow = {
      ...ROW_NO_LISTING,
      suggestible: false,
      listing: { symbol: "QFRB", exchange: "NasdaqGS", quoteCurrency: "USD", source: "AUTOMATIC", lastCloseDate: "2026-12-03" },
      evidence: passedEvidence(3, 3),
      state: "MATCHED",
      reason: null,
      attention: false
    };
    serve({ "POST /api/listings/suggest": () => json({ answer: "NONE", unavailableReason: null, published: false, valuationStale: true, alternatives: [], row: matched }) });
    // An identifier provider's listing passed on the way and was published; the model was not needed.
    // Not suggestible, so the page asks nothing by itself.
    const rows = demoInstrumentReview.rows.map((row) => (row.instrumentToken === ROW_NO_LISTING.instrumentToken ? { ...row, suggestible: false } : row));
    show({ ...demoInstrumentReview, rows, suggestionsEnabled: true });
    openPanel(ROW_NO_LISTING.file.name);
    expect(screen.queryByText("Your changes apply at the next valuation build.")).not.toBeInTheDocument();
    fireEvent.click(within(panel()).getByRole("button", { name: "Suggest listings" }));
    expect(await screen.findByText("Your changes apply at the next valuation build.")).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("undoes the user's choice with the revision it read", async () => {
    serve({
      "DELETE /api/listings/choice": () =>
        json({ row: { ...ROW_CHOSEN, listing: { ...ROW_CHOSEN.listing!, source: "AUTOMATIC" }, state: "MATCHED", choice: null }, valuationStale: true })
    });
    show({ ...demoInstrumentReview, counts: { ...demoInstrumentReview.counts, attention: 0 } });
    openPanel("Fernhollow Sustainable Bond Fund");
    expect(within(panel()).getByRole("button", { name: "Already your choice" })).toBeDisabled();
    fireEvent.click(within(panel()).getByRole("button", { name: "Undo my choice" }));
    expect(await screen.findByText("Your choice is undone. Fernhollow Sustainable Bond Fund is priced automatically again.")).toBeInTheDocument();
    expect(bodiesOf(fetchMock, "DELETE /api/listings/choice")).toEqual([{ instrumentToken: "tok-fernhollow", expectedRevision: 2 }]);
    expect(within(rowOf("Fernhollow Sustainable Bond Fund")).getByText("Automatic")).toBeInTheDocument();
  });

  it("confirms an unchecked listing in one click from the row", async () => {
    serve({ "PUT /api/listings/choice": () => json({ row: { ...ROW_UNVERIFIED, listing: { ...ROW_UNVERIFIED.listing!, source: "YOUR_CHOICE" }, state: "CHOSEN", reason: null, attention: false, choice: { kind: "LISTING", origin: "CONFIRMED", revision: 1, chosenAt: "2026-12-04T09:00:00.000Z" } }, valuationStale: true }) });
    show();
    fireEvent.click(actionsOf("Saltmarsh Water plc").getByRole("button", { name: "Confirm SMW.L for Saltmarsh Water plc" }));
    expect(await screen.findByText("Confirmed. Saltmarsh Water plc stays priced from SMW.L.")).toBeInTheDocument();
    expect(bodiesOf(fetchMock, "PUT /api/listings/choice")).toEqual([{ instrumentToken: "tok-saltmarsh", kind: "LISTING", symbol: "SMW.L", origin: "CONFIRMED", expectedRevision: null }]);
    expect(within(rowOf("Saltmarsh Water plc")).getByText("Your choice")).toBeInTheDocument();
    expect(actionsOf("Saltmarsh Water plc").queryByRole("button", { name: /^Confirm/ })).not.toBeInTheDocument();
  });

  it("opens the panel with the reason when a one-click Confirm fails, and says a lost connection in words", async () => {
    serve({ "PUT /api/listings/choice": () => Promise.reject(new TypeError("Failed to fetch")) });
    show();
    fireEvent.click(actionsOf("Saltmarsh Water plc").getByRole("button", { name: "Confirm SMW.L for Saltmarsh Water plc" }));
    expect(await within(await screen.findByRole("group", { name: /^Choose how Saltmarsh/ })).findByRole("alert")).toHaveTextContent(
      "Couldn’t reach Portfolytics. Check your connection and try again."
    );
  });
});
