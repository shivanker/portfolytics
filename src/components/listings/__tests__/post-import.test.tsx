// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PostImportListings } from "@/components/listings/PostImportListings";
import { ImportForm } from "@/components/ImportForm";
import type { StatementPreview } from "@/lib/import/statements";
import { summaryAllMatched, summaryNoInstruments, summaryPending, summaryWithAttention } from "@/lib/listings/fixtures";
import { json, routeFetch } from "./harness";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function serveSummary(body: unknown, status = 200) {
  const fetchMock = routeFetch({ "GET /api/listings/summary": () => json(body, status) });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("PostImportListings", () => {
  it("asks for the import's own summary and links to the review when something wants a look", async () => {
    const fetchMock = serveSummary(summaryWithAttention);
    render(<PostImportListings batchId="batch-1" />);
    expect(await screen.findByText(/10 of 12 instruments are priced from market listings; 2 want a look\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Review instrument prices →" })).toHaveAttribute("href", "/instruments");
    expect(fetchMock.mock.calls[0][0]).toBe("/api/listings/summary?batch=batch-1");
  });

  it("says all are priced, with a plain link", async () => {
    serveSummary(summaryAllMatched);
    render(<PostImportListings batchId="batch-1" />);
    expect(await screen.findByText(/All 12 instruments are priced from market listings\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "See instrument prices" })).toHaveAttribute("href", "/instruments");
  });

  it("says how many are still being matched", async () => {
    serveSummary(summaryPending);
    render(<PostImportListings batchId="batch-1" />);
    expect(await screen.findByText(/1 wants a look\. 3 are still being matched\./)).toBeInTheDocument();
    expect(screen.queryByText(/the next time you open Portfolytics/)).not.toBeInTheDocument();
  });

  it("adds when they are matched after a prepare loop that ended with instruments pending (WP32)", async () => {
    serveSummary(summaryPending);
    render(<PostImportListings batchId="batch-1" leftPending />);
    expect(await screen.findByText(/3 are still being matched\. They are matched the next time you open Portfolytics\./)).toBeInTheDocument();
  });

  it.each([
    ["a failed summary", { error: "Something went wrong.", code: "PROVIDER_ERROR" }, 500],
    ["an import without instruments", summaryNoInstruments, 200],
    ["an answer that is not a summary", { status: "DONE" }, 200]
  ])("prints nothing for %s", async (_name, body, status) => {
    const fetchMock = serveSummary(body, status);
    render(<PostImportListings batchId="batch-1" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByTestId("post-import-listings")).not.toBeInTheDocument();
  });

  it("asks suggestions for the summary's suggestible instruments one at a time, then reads the summary again", async () => {
    let summaries = 0;
    const fetchMock = routeFetch({
      "GET /api/listings/summary": () => json(++summaries === 1 ? { ...summaryWithAttention, suggestible: ["tok-a", "tok-b"] } : { ...summaryWithAttention, matched: 11, attention: 1 }),
      "POST /api/listings/suggest": (body) => json({ answer: "SUGGESTED", unavailableReason: null, published: (body as { instrumentToken: string }).instrumentToken === "tok-a", row: {}, alternatives: [] })
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<PostImportListings batchId="batch-1" />);
    expect(await screen.findByText(/11 of 12 instruments are priced from market listings; 1 wants a look\./)).toBeInTheDocument();
    expect(fetchMock.mock.calls.map(([url, init]) => `${(init as RequestInit).method} ${url}`)).toEqual([
      "GET /api/listings/summary?batch=batch-1",
      "POST /api/listings/suggest",
      "POST /api/listings/suggest",
      "GET /api/listings/summary?batch=batch-1"
    ]);
  });
});

describe("ImportForm's post-import step", () => {
  const PREVIEW = {
    id: "batch-7",
    status: "STAGED",
    fileName: "statement.csv",
    format: { id: "generic-csv", label: "Generic transactions CSV", reason: "test" },
    period: null,
    timeZone: null,
    accounts: [{ name: "Test account", institution: "Test Broker", accountType: "GIA", currency: "GBP", status: "existing", accountId: "acc-1" }],
    counts: { rows: 1, new: 1, duplicate: 0, conflict: 0, invalid: 0, heldOut: 0 },
    rows: [],
    heldOut: [],
    selfCheck: null,
    evidence: [],
    notes: [],
    warnings: []
  } as unknown as StatementPreview;

  beforeEach(() => refresh.mockReset());

  it("prints the summary of the committed batch after the prepare loop ends", async () => {
    const order: string[] = [];
    const fetchMock = vi.fn(async (url: string) => {
      order.push(url);
      if (url === "/api/imports/preview") return json(PREVIEW);
      if (url === "/api/imports/batch-7/commit") return json({ insertedCount: 1, duplicateCount: 0, conflictCount: 0, evidence: { stored: 0, duplicate: 0, conflict: 0 } });
      if (url === "/api/market-data/prepare") return json({ status: "DONE", instrumentsPending: 0, listingsPending: 0 });
      if (url === "/api/listings/summary?batch=batch-7") return json(summaryWithAttention);
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ImportForm accounts={[{ id: "acc-1", name: "Test account", institutionSlug: "test", institution: "Test Broker", currency: "GBP" }]} institutions={[]} baseCurrency="GBP" />);
    const file = new File(["Date,Action,Amount\n2025-04-02,Deposit,1000\n"], "statement.csv", { type: "text/csv" });
    Object.defineProperty(file, "stream", { value: () => new Response("Date,Action,Amount\n2025-04-02,Deposit,1000\n").body });
    fireEvent.change(screen.getByLabelText("File"), { target: { files: [file] } });
    fireEvent.submit(screen.getByRole("button", { name: "Preview import" }).closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: "Commit 1 new row" }));
    expect(await screen.findByText(/10 of 12 instruments are priced from market listings; 2 want a look\./)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Review instrument prices →" })).toHaveAttribute("href", "/instruments");
    expect(order).toEqual(["/api/imports/preview", "/api/imports/batch-7/commit", "/api/market-data/prepare", "/api/listings/summary?batch=batch-7"]);
  });

  it("adds when they are matched when the loop ended with instruments still pending", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/imports/preview") return json(PREVIEW);
      if (url === "/api/imports/batch-7/commit")
        return json({ insertedCount: 1, duplicateCount: 0, conflictCount: 0, evidence: { stored: 0, duplicate: 0, conflict: 0 }, afterCommit: { marketData: { status: "ON_NEXT_VISIT", instrumentsPending: 3 } } });
      // A rate limit ends the loop with instruments left.
      if (url === "/api/market-data/prepare") return json({ status: "DONE", instrumentsPending: 3, listingsPending: 0 });
      if (url === "/api/listings/summary?batch=batch-7") return json(summaryPending);
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ImportForm accounts={[{ id: "acc-1", name: "Test account", institutionSlug: "test", institution: "Test Broker", currency: "GBP" }]} institutions={[]} baseCurrency="GBP" />);
    const file = new File(["Date,Action,Amount\n2025-04-02,Deposit,1000\n"], "statement.csv", { type: "text/csv" });
    Object.defineProperty(file, "stream", { value: () => new Response("Date,Action,Amount\n2025-04-02,Deposit,1000\n").body });
    fireEvent.change(screen.getByLabelText("File"), { target: { files: [file] } });
    fireEvent.submit(screen.getByRole("button", { name: "Preview import" }).closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: "Commit 1 new row" }));
    expect(await screen.findByText(/3 are still being matched\. They are matched the next time you open Portfolytics\./)).toBeInTheDocument();
    // The leave sentence belongs to the loop; the summary replaces it.
    expect(screen.queryByText(/You can leave this page/)).not.toBeInTheDocument();
  });

  it("adds nothing when the loop ended with every instrument matched", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === "/api/imports/preview") return json(PREVIEW);
      if (url === "/api/imports/batch-7/commit")
        return json({ insertedCount: 1, duplicateCount: 0, conflictCount: 0, evidence: { stored: 0, duplicate: 0, conflict: 0 }, afterCommit: { marketData: { status: "ON_NEXT_VISIT", instrumentsPending: 3 } } });
      if (url === "/api/market-data/prepare") return json({ status: "DONE", instrumentsPending: 0, listingsPending: 0 });
      if (url === "/api/listings/summary?batch=batch-7") return json(summaryPending);
      throw new Error(`Unexpected request ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<ImportForm accounts={[{ id: "acc-1", name: "Test account", institutionSlug: "test", institution: "Test Broker", currency: "GBP" }]} institutions={[]} baseCurrency="GBP" />);
    const file = new File(["Date,Action,Amount\n2025-04-02,Deposit,1000\n"], "statement.csv", { type: "text/csv" });
    Object.defineProperty(file, "stream", { value: () => new Response("Date,Action,Amount\n2025-04-02,Deposit,1000\n").body });
    fireEvent.change(screen.getByLabelText("File"), { target: { files: [file] } });
    fireEvent.submit(screen.getByRole("button", { name: "Preview import" }).closest("form")!);
    fireEvent.click(await screen.findByRole("button", { name: "Commit 1 new row" }));
    expect(await screen.findByText(/3 are still being matched\./)).toBeInTheDocument();
    expect(screen.queryByText(/the next time you open Portfolytics/)).not.toBeInTheDocument();
  });
});
